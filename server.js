import 'dotenv/config'
import express from 'express'
import http from 'http'
import cors from 'cors'

import games from './games/index.js'
import { closeBrowser } from './browser.js'
import { createPoller, getLatestGames } from './gameService.js'
import { logGameError } from './errorLog.js'
import { createWSServer, routeUpgrades } from './wsServer.js'
import { connectMongo, ensureGameIndexes, closeMongo } from './mongo.js'

const PORT = Number(process.env.PORT) || 3000

// Polling / watchdog settings
const POLL_INTERVAL_MS = 2000
const POLL_TIMEOUT_MS = 15000
const RECOVER_TIMEOUT_MS = 45000
// A loaded page is never reloaded unless it produces no new games for STALE_AFTER_MS.
// Before that, failures are handled by repairing the tab in place (no navigation).
const REPAIR_AFTER_FAILURES = 2
const REPAIR_AFTER_IDLE_MS = 300 * 1000           // no new game for 300s => try in-place repair
const STALE_AFTER_MS = 10 * 60 * 1000             // no new game for 10 min => reload
// Failed opens back off (5s, 10s, 20s ... 5 min) until the page produces new games.
const RESTART_BACKOFF_START_MS = 5000
const RESTART_BACKOFF_MAX_MS = 5 * 60 * 1000
// Memory watchdog: reload a tab before a leak can exhaust the machine's memory.
const MEMORY_CHECK_MS = 60 * 1000
const MEMORY_RELOAD_MB = 600                      // JS heap size that triggers a reload
const MEMORY_RELOAD_MIN_INTERVAL_MS = 30 * 60 * 1000
const MEMORY_LOG_MS = 30 * 60 * 1000              // log each tab's memory this often
const MONGO_RETRY_MS = 10 * 1000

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

// Wait for MongoDB instead of exiting: every pm2 restart reloads both pages.
async function connectWithRetry() {
  for (;;) {
    try {
      const db = await connectMongo()
      for (const game of games) await ensureGameIndexes(game.collection)
      return db
    } catch (err) {
      console.error(`MongoDB unavailable, retrying in ${MONGO_RETRY_MS / 1000}s: ${err.message}`)
      await new Promise(resolve => setTimeout(resolve, MONGO_RETRY_MS))
    }
  }
}

const mongo = await connectWithRetry()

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

const isDbError = err => /^Mongo/.test(err?.name ?? '')

const withTimeout = (promise, ms, label = 'poll') => {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function startPollLoop(game, ws) {
  const poll = createPoller(game)
  let failures = 0
  let lastNewGameAt = Date.now()
  let repairTried = false
  let restartBackoffMs = RESTART_BACKOFF_START_MS
  let nextRestartAllowedAt = 0
  let lastMemoryCheckAt = 0
  let lastMemoryLogAt = 0
  let lastMemoryReloadAt = 0
  let timer

  // Last resort: close the tab and navigate again (backs off on repeat).
  async function reopen(reason) {
    if (Date.now() < nextRestartAllowedAt) return
    await logGameError(game, 'Opening page', reason, 'warn')

    try {
      await game.open()
      failures = 0
    } catch (err) {
      await logGameError(game, 'Open failed', err)
    }
    lastNewGameAt = Date.now()
    repairTried = false
    nextRestartAllowedAt = Date.now() + restartBackoffMs
    restartBackoffMs = Math.min(restartBackoffMs * 2, RESTART_BACKOFF_MAX_MS)
  }

  // Fix the tab without reloading; escalate to reopen() only if that didn't help.
  async function maybeRecover() {
    if (!game.isReady()) return reopen('page not open')

    const idleMs = Date.now() - lastNewGameAt

    if (!repairTried && (failures >= REPAIR_AFTER_FAILURES || idleMs > REPAIR_AFTER_IDLE_MS)) {
      repairTried = true
      const reason = failures >= REPAIR_AFTER_FAILURES
        ? `${failures} failed polls in a row`
        : `no new games for ${Math.round(idleMs / 1000)}s`
      await logGameError(game, 'Repairing page in place', reason, 'warn')
      try {
        await withTimeout(game.recover(), RECOVER_TIMEOUT_MS, 'repair')
      } catch (err) {
        await logGameError(game, 'Repair failed', err)
      }
      return
    }

    if (idleMs > STALE_AFTER_MS) return reopen('no new games for 10 min (stale page)')
  }

  async function checkMemory() {
    const now = Date.now()
    if (!game.isReady() || now - lastMemoryCheckAt < MEMORY_CHECK_MS) return
    lastMemoryCheckAt = now

    let mem
    try {
      mem = await withTimeout(game.memory(), 10000, 'memory check')
    } catch (err) {
      return logGameError(game, 'Memory check failed', err, 'warn')
    }
    const usage = `JS heap ${mem.heapMB} MB, DOM nodes ${mem.nodes}`

    if (now - lastMemoryLogAt >= MEMORY_LOG_MS) {
      lastMemoryLogAt = now
      console.log(`[${game.name}] Page memory: ${usage}`)
    }

    if (mem.heapMB >= MEMORY_RELOAD_MB && now - lastMemoryReloadAt >= MEMORY_RELOAD_MIN_INTERVAL_MS) {
      lastMemoryReloadAt = now
      nextRestartAllowedAt = 0 // memory beats the failed-open backoff
      await reopen(`page uses too much memory (${usage})`)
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
            // The page is healthy again: allow future repairs and fast reloads.
            repairTried = false
            restartBackoffMs = RESTART_BACKOFF_START_MS
            nextRestartAllowedAt = 0
          }),
          POLL_TIMEOUT_MS
        )

        if (hasNew) ws.broadcast(await getLatestGames(game.collection, 10))
        failures = 0
      } catch (err) {
        if (isDbError(err)) {
          // The page is fine; don't let a database outage trigger repairs or reloads.
          lastNewGameAt = Date.now()
          await logGameError(game, 'Saving failed (MongoDB)', err)
        } else {
          failures++
          await logGameError(game, `Poll failed (${failures})`, err)
        }
      }
    }

    await checkMemory()
    await maybeRecover()

    // Schedule the next run only after this one finishes (no overlapping polls)
    if (!shuttingDown) timer = setTimeout(tick, POLL_INTERVAL_MS)
  }

  tick()
  return { stop: () => clearTimeout(timer) }
}

for (const game of games) loops.push(startPollLoop(game, wsByPath[game.wsPath]))

//-------------------------------------------------
// Graceful shutdown
//-------------------------------------------------

async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`${signal} received, shutting down...`)

  loops.forEach(loop => loop.stop())
  Object.values(wsByPath).forEach(wss => wss.close())
  server.close()
  await closeBrowser()
  await closeMongo()
  process.exit(0)
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
