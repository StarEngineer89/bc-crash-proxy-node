import 'dotenv/config'
import { openPage, removePopOverlayers, getPageMemory } from '../browser.js'
import { logGameError } from '../errorLog.js'

const URL = process.env.CRASHX_URL || 'https://playbc.fun/game/crashx'
const STRIP = '.min-w-0 > .crashx-light-tile'
const HASH_HEADER = 'table th:has-text("Hash")'

const POPUP_RETRY_MS = 30 * 1000

let page
let lastPopupAttemptAt = 0

// The History popup is the only place the hash is shown; keep it open.
async function openHistoryPopup(p) {
  await removePopOverlayers(p)
  if (await p.locator(HASH_HEADER).count()) return
  await p.click(`${STRIP} .crashx-history-entry`, { timeout: 10000 })
  await p.locator(HASH_HEADER).first().waitFor({ state: 'visible', timeout: 15000 })
}

function isReady() {
  return !!page && !page.isClosed()
}

async function open() {
  try { await page?.close() } catch {}
  page = null

  const p = await openPage(URL, 'CrashX')
  try {
    await p.locator(`${STRIP} button[data-round]`).first()
      .waitFor({ state: 'visible', timeout: 40000 })

    try {
      await openHistoryPopup(p)
    } catch (err) {
      await logGameError(game, 'History popup unavailable, hashes will be missing', err, 'warn')
    }
  } catch (err) {
    await p.close().catch(() => {})
    throw err
  }

  page = p
  console.log('✅ CrashX page ready')
}

async function extractRows() {
  return page.evaluate(strip => {
    const toRate = text => {
      const t = text.replace(/[,×x\s]/gi, '')
      if (!/^\d+(?:\.\d+)?$/.test(t)) return null
      const n = Number(t)
      return Number.isFinite(n) && n > 0 ? n : null
    }
    const byId = new Map()

    // Results strip: <button data-round="58189"> ... <span>15.96×</span>
    for (const btn of document.querySelectorAll(`${strip} button[data-round]`)) {
      const id = btn.dataset.round
      const rate = toRate(btn.querySelector('span.flex-col > span:last-child')?.textContent ?? '')
      if (!/^\d+$/.test(id) || rate === null) continue
      byId.set(Number(id), { gameId: Number(id), rate, hash: null })
    }

    // History popup table: Game ID | Result | Hash
    for (const tr of document.querySelectorAll('table tbody tr')) {
      const td = tr.querySelectorAll('td')
      if (td.length < 3) continue
      const id = td[0].textContent.trim().replace(/,/g, '')
      const rate = toRate(td[1].textContent)
      const hash = td[2].textContent.trim()
      if (!/^\d+$/.test(id) || rate === null || !/^[0-9a-f]{16,}$/i.test(hash)) continue
      const prev = byId.get(Number(id))
      byId.set(Number(id), { gameId: Number(id), rate: prev?.rate ?? rate, hash })
    }

    return [...byId.values()]
  }, STRIP)
}

// Returns rows sorted oldest -> newest. `hash` is null if the popup is closed.
async function fetchHistory() {
  if (!isReady()) throw new Error('CrashX page is not available')

  let results = await extractRows()

  // Hashes missing => popup probably closed. Re-open it, at most every POPUP_RETRY_MS,
  // so a stuck popup can't eat the poll timeout on every tick.
  if (results.length > 0 && results.some(r => !r.hash) &&
      Date.now() - lastPopupAttemptAt > POPUP_RETRY_MS) {
    lastPopupAttemptAt = Date.now()
    try {
      await openHistoryPopup(page)
      results = await extractRows()
    } catch (err) {
      logGameError(game, 'History popup recovery failed', err) // not awaited: keep the poll fast
    }
  }

  if (results.length === 0) throw new Error('No CrashX results found')

  return results.sort((a, b) => a.gameId - b.gameId)
}

// Repairs the open tab in place (no navigation): wait for the strip, re-open the popup.
async function recover() {
  if (!isReady()) throw new Error('CrashX page is not available')
  await removePopOverlayers(page)
  await page.locator(`${STRIP} button[data-round]`).first()
    .waitFor({ state: 'visible', timeout: 20000 })
  lastPopupAttemptAt = Date.now()
  await openHistoryPopup(page)
}

const game = {
  name: 'crashx',
  url: URL,
  collection: 'crashx_games',
  apiPrefix: '/api/crashx',
  wsPath: '/crashx',
  isReady,
  open,
  recover,
  fetchHistory,
  memory: () => getPageMemory(page)
}

export default game
