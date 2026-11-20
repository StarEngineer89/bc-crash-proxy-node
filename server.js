import 'dotenv/config'
import express from 'express'
import http from 'http'
import cors from 'cors'

import games from './games/index.js'
import { closeBrowser } from './browser.js'
import { createPoller, getLatestGames } from './gameService.js'
import { createWSServer, routeUpgrades } from './wsServer.js'
import { connectMongo, ensureGameIndexes, closeMongo } from './mongo.js'

const PORT = Number(process.env.PORT) || 3000

// Polling / watchdog settings
const POLL_INTERVAL_MS = 2000
const POLL_TIMEOUT_MS = 15000
const MAX_FAILURES = 5
const STALE_AFTER_MS = 2 * 60 * 1000              // no new game for 2 min => stale page
const SCHEDULED_RESTART_MS = 6 * 60 * 60 * 1000   // periodic browser restart to avoid memory growth
const RESTART_BACKOFF_START_MS = 5000
const RESTART_BACKOFF_MAX_MS = 5 * 60 * 1000

const INIT_LIMIT = 2000
const BY_DATE_LIMIT = 10000

process.on('unhandledRejection', err => {
  console.error('Unhandled rejection:', err)
})
process.on('uncaughtException', err => {
  console.error('Uncaught exception:', err)
  process.exit(1) // let pm2/systemd restart us in a clean state
})

//-------------------------------------------------
// HTTP + WebSocket
//-------------------------------------------------

const mongo = await connectMongo()
for (const game of games) await ensureGameIndexes(game.collection)

const app = express()
app.use(cors({ origin: '*' }))

const server = http.createServer(app)

function registerGameRoutes(game) {
  const collection = mongo.collection(game.collection)

  app.get(`${game.apiPrefix}/init`, async (req, res) => {
    try {
      const data = await collection
        .find({})
        .sort({ gameId: -1 })
        .limit(INIT_LIMIT)
        .toArray()

      res.json({ success: true, data: data.reverse() }) // ASC for frontend
    } catch (err) {
      res.status(500).json({ success: false, message: err.message })
    }
  })

  app.get(`${game.apiPrefix}/by-date`, async (req, res) => {
    try {
      const start = new Date(req.query.startDate).getTime()
      const end = new Date(req.query.endDate).getTime()

      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
        return res.status(400).json({
          success: false,
          message: 'startDate and endDate must be valid dates with startDate <= endDate'
        })
      }

      const data = await collection
        .find({ createdAt: { $gte: start, $lte: end } })
        .sort({ gameId: 1 })
        .limit(BY_DATE_LIMIT)
        .toArray()

      res.json({ success: true, data })
    } catch (err) {
      res.status(500).json({ success: false, message: err.message })
    }
  })
}

const wsByPath = {}
for (const game of games) {
  registerGameRoutes(game)
  wsByPath[game.wsPath] = createWSServer(() => getLatestGames(game.collection, 10))
}
// Unknown WS paths go to the '/' game (Crash), as before.
routeUpgrades(server, wsByPath, wsByPath['/'])

server.listen(PORT, () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`)
})

//-------------------------------------------------
// Polling loops with watchdog (one per game)
//-------------------------------------------------

let shuttingDown = false
const loops = []

const withTimeout = (promise, ms) => {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('poll timeout')), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function startPollLoop(game, ws) {
  const poll = createPoller(game)
  let failures = 0
  let lastNewGameAt = Date.now()
  let restartBackoffMs = RESTART_BACKOFF_START_MS
  let nextRestartAllowedAt = 0
  let timer

  // (Re)open the game's tab when it is missing, failing or stale.
  async function maybeRecover() {
    const now = Date.now()
    if (now < nextRestartAllowedAt) return

    const notReady = !game.isReady()
    const stale = now - lastNewGameAt > STALE_AFTER_MS
    if (!notReady && failures < MAX_FAILURES && !stale) return

    const reason =
      notReady ? 'page not open'
      : failures >= MAX_FAILURES ? 'too many failures'
      : 'no new games (stale page)'
    console.warn(`[${game.name}] Opening page: ${reason}`)

    try {
      await game.open()
      failures = 0
      lastNewGameAt = Date.now()
      restartBackoffMs = RESTART_BACKOFF_START_MS
    } catch (err) {
      console.error(`[${game.name}] Open failed:`, err.message)
      nextRestartAllowedAt = Date.now() + restartBackoffMs
      restartBackoffMs = Math.min(restartBackoffMs * 2, RESTART_BACKOFF_MAX_MS)
    }
  }

  async function tick() {
    if (game.isReady()) {
      try {
        let hasNew = false

        await withTimeout(
          poll(() => {
            lastNewGameAt = Date.now()
            hasNew = true
          }),
          POLL_TIMEOUT_MS
        )

        if (hasNew) ws.broadcast(await getLatestGames(game.collection, 10))
        failures = 0
      } catch (err) {
        failures++
        console.error(`[${game.name}] Poll failed (${failures}):`, err.message)
      }
    }

    await maybeRecover()

    // Schedule the next run only after this one finishes (no overlapping polls)
    if (!shuttingDown) timer = setTimeout(tick, POLL_INTERVAL_MS)
  }

  tick()
  return { stop: () => clearTimeout(timer) }
}

for (const game of games) loops.push(startPollLoop(game, wsByPath[game.wsPath]))

// Closing the browser closes every tab; each loop reopens its page on the next tick.
const restartTimer = setInterval(() => {
  console.warn('♻️ Scheduled browser restart')
  closeBrowser()
}, SCHEDULED_RESTART_MS)

//-------------------------------------------------
// Graceful shutdown
//-------------------------------------------------

async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`${signal} received, shutting down...`)

  loops.forEach(loop => loop.stop())
  clearInterval(restartTimer)
  Object.values(wsByPath).forEach(wss => wss.close())
  server.close()
  await closeBrowser()
  await closeMongo()
  process.exit(0)
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
