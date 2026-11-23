import 'dotenv/config'
import { chromium } from 'playwright'

// One shared browser/context; every game opens its own tab in it.
let browser
let context
let launching

function launchOptions() {
  const options = { headless: true }
  if (process.env.PROXY_URL) {
    options.proxy = {
      server: process.env.PROXY_URL,
      username: process.env.PROXY_USERNAME,
      password: process.env.PROXY_PASSWORD
    }
  }
  return options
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
    page.on('crash', () => console.error(`${label} page crashed`))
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
