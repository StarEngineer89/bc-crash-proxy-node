import { getLatestGames } from './gameService.js'

const LOOKUP_TIMEOUT_MS = 2000

// Last known game per collection, used when MongoDB can't be read.
const lastKnown = new Map()

async function getLastGame(collection) {
  let timer
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('lookup timeout')), LOOKUP_TIMEOUT_MS)
    })
    const [game] = await Promise.race([getLatestGames(collection, 1), timeout])
    if (game) lastKnown.set(collection, game)
  } catch {
    // Logging must never fail; fall back to the last known game.
  } finally {
    clearTimeout(timer)
  }
  return lastKnown.get(collection)
}

// Playwright errors span several lines and contain color codes; keep them on one line.
function toReason(reason) {
  return String(reason?.message ?? reason)
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// Logs: [crash] Poll failed (1) | reason: ... | last gameId: 123 | hash: abc
// `game` needs { name, collection }; `reason` is an Error or a string. Never throws.
export async function logGameError(game, event, reason, level = 'error') {
  const last = await getLastGame(game.collection)
  console[level](
    `[${game.name}] ${event} | reason: ${toReason(reason)}` +
    ` | last gameId: ${last?.gameId ?? 'unknown'} | hash: ${last?.hash ?? 'unknown'}`
  )
}
