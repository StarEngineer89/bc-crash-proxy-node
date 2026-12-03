import 'dotenv/config'
import { openPage, removePopOverlayers, getPageMemory } from '../browser.js'

const URL = process.env.TARGET_URL || 'https://bc.fun/game/crash'
const DEBUG_SHOT_INTERVAL_MS = 5 * 60 * 1000

let page
let lastDebugShotAt = 0

async function preparePage(p) {
  await removePopOverlayers(p)
  await p.addStyleTag({
    content: `
      .dialog-root, .dialog-title, .header, .footer,
      .chat-room, .announcement, .popup, .modal {
        display: none !important;
      }
      body {
        overflow: hidden !important;
        zoom: 0.5;
      }
    `
  })
}

async function openHistoryTab(p) {
  const historyTab = p.getByText('History', { exact: true }).first()
  await historyTab.waitFor({ state: 'visible', timeout: 20000 })

  const isSelected = (await historyTab.getAttribute('aria-selected')) === 'true'
  if (!isSelected) await historyTab.click({ timeout: 10000 })

  // Allow the history content to render.
  await p.waitForTimeout(3000)
}

function isReady() {
  return !!page && !page.isClosed()
}

async function open() {
  try { await page?.close() } catch {}
  page = null

  const p = await openPage(URL, 'Crash')
  try {
    await preparePage(p)
    await openHistoryTab(p)
  } catch (err) {
    await p.close().catch(() => {})
    throw err
  }

  page = p
  console.log('✅ Crash page ready')
}

async function extractRows() {
  return page.evaluate(() => {
    const output = []
    const seen = new Set()

    for (const row of document.querySelectorAll('.tabs-content div.grid')) {
      const cells = row.children
      if (cells.length < 3) continue

      // Game ID is nested inside the first cell.
      const id = cells[0]
        .querySelector('span.hover\\:underline')
        ?.innerText.trim().replace(/,/g, '')
      const rate = cells[1].innerText.trim().replace(/,/g, '')
      const hash = cells[2].innerText.trim().replace(/,/g, '')

      if (!id || !rate || !hash) continue
      if (!/^\d+$/.test(id)) continue
      if (!/^\d+(?:\.\d+)?\s*x?$/i.test(rate)) continue

      const numericRate = Number(rate.replace(/x$/i, ''))
      if (!Number.isFinite(numericRate) || numericRate <= 0) continue

      const key = `${id}:${numericRate}`
      if (seen.has(key)) continue
      seen.add(key)

      output.push({ gameId: Number(id), rate: numericRate, hash })
    }

    return output
  })
}

async function captureDebugInfo() {
  if (Date.now() - lastDebugShotAt < DEBUG_SHOT_INTERVAL_MS) return
  lastDebugShotAt = Date.now()

  try {
    await page.screenshot({ path: 'history-debug.png', fullPage: true })
    const text = await page.locator('body').innerText()
    console.error('Visible page text (first 2000 chars):\n', text.slice(0, 2000))
  } catch (err) {
    console.error('Debug capture failed:', err.message)
  }
}

// Returns rows sorted oldest -> newest.
async function fetchHistory() {
  if (!isReady()) throw new Error('Crash page is not available')

  const results = await extractRows()

  // Recovery (re-selecting the History tab) is done by recover(), outside the poll timeout.
  if (results.length === 0) {
    console.error('No results extracted. Current URL:', page.url())
    await captureDebugInfo()
    throw new Error('No history results found. Inspect history-debug.png and adjust selectors.')
  }

  return results.sort((a, b) => a.gameId - b.gameId)
}

// Repairs the open tab in place (no navigation): re-hide overlays, re-select History.
async function recover() {
  if (!isReady()) throw new Error('Crash page is not available')
  await preparePage(page)
  await openHistoryTab(page)
}

export default {
  name: 'crash',
  url: URL,
  collection: 'crash_games',
  apiPrefix: '/api/games', // kept for existing clients
  wsPath: '/',             // also receives any unknown WS path
  isReady,
  open,
  recover,
  fetchHistory,
  memory: () => getPageMemory(page)
}
