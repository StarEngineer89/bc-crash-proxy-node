import 'dotenv/config'
import { chromium } from 'playwright'

// One shared browser/context; every game opens its own tab in it.
let browser
let context
let launching

const TAB_HEAP_LIMIT_MB = 1024

function launchOptions() {
  // Cap each tab's JS heap so a leaking page crashes its own tab instead of
  // exhausting the machine's memory (a 4 GB tab once took MongoDB down with it).
  const options = { headless: true, args: [`--js-flags=--max-old-space-size=${TAB_HEAP_LIMIT_MB}`] }
  if (process.env.PROXY_URL) {
    options.proxy = {
      server: process.env.PROXY_URL,
      username: process.env.PROXY_USERNAME,
      password: process.env.PROXY_PASSWORD
    }
  }
  return options
}

// The scrapers only read text, so anything visual or third-party is wasted proxy traffic.
// CrashX alone streams ~8 GB/day of 200-500 KB player avatars if images are allowed.
// (Note: routing disables Playwright's HTTP cache; that only costs extra on a reopen.)
const BLOCKED_TYPES = new Set(['image', 'media', 'font'])
const BLOCKED_HOSTS = [
  'hcaptcha.com', 'googletagmanager.com', 'google-analytics.com', 'analytics.google.com',
  'doubleclick.net', 'google.com', 'google.fi', 'cloudflareinsights.com', 'sentry.io',
  'intercom.io', 'ensighten.com', 'mediamathrdrt.com', 'prdredir.com', 'athena-tech.eu',
  'rtgio.co', 'wewomedia.com', 'rtmark.net', 'lnearn.com', 'adssistem.com', 'shop-cart.app',
  'sptpub.com', 'anjcdn.org', 'anjouangaming.org', 'gamecheck.cloud'
]

function blockUnneeded(route) {
  const req = route.request()
  if (BLOCKED_TYPES.has(req.resourceType())) return route.abort()

  const { hostname } = new URL(req.url())
  if (BLOCKED_HOSTS.some(h => hostname === h || hostname.endsWith('.' + h))) return route.abort()

  return route.continue()
}

async function launch() {
  const b = await chromium.launch(launchOptions())
  b.on('disconnected', () => {
    if (browser !== b) return
    console.error('Browser disconnected')
    browser = context = null
  })

  let ctx
  try {
    ctx = await b.newContext({ viewport: { width: 1400, height: 900 } })
    await ctx.route('**/*', blockUnneeded)
  } catch (err) {
    await b.close().catch(() => {})
    throw err
  }
  browser = b
  context = ctx
  console.log('✅ Browser launched')
}

// Launches the browser on first use; concurrent callers share one launch.
export async function getContext() {
  if (context) return context
  launching ??= launch().finally(() => { launching = null })
  await launching
  return context
}

// Closing the browser closes every game tab; each game reopens on its next poll.
export async function closeBrowser() {
  const b = browser
  browser = context = null
  try { await b?.close() } catch {}
}

// Navigations run one at a time so the games don't open proxy tunnels simultaneously.
let navQueue = Promise.resolve()

export function openPage(url, label) {
  const run = navQueue.then(async () => {
    const page = await (await getContext()).newPage()
    page.on('crash', () => {
      console.error(`${label} page crashed`)
      // A crashed tab never recovers; closing it lets the poll loop reopen it right away.
      page.close().catch(() => {})
    })
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
    } catch (err) {
      await page.close().catch(() => {})
      throw err
    }
    return page
  })
  navQueue = run.catch(() => {})
  return run
}

// JS heap size and DOM node count of a tab, read through the DevTools protocol.
export async function getPageMemory(page) {
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('Performance.enable')
    const { metrics } = await cdp.send('Performance.getMetrics')
    const m = Object.fromEntries(metrics.map(x => [x.name, x.value]))
    return { heapMB: Math.round(m.JSHeapTotalSize / 1048576), nodes: m.Nodes }
  } finally {
    await cdp.detach().catch(() => {})
  }
}

export async function removePopOverlayers(page) {
  try {
    const removed = await page.evaluate(() => {
      const els = document.querySelectorAll('.pop-overlayer')
      els.forEach(el => el.remove())
      return els.length
    })
    if (removed > 0) console.log(`🧹 Removed ${removed} .pop-overlayer element(s)`)
  } catch (err) {
    console.error('Failed to remove .pop-overlayer:', err.message)
  }
}
