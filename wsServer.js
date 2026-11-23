import { WebSocketServer } from 'ws'

// Pings keep idle connections alive through proxies/NATs and detect dead clients.
const HEARTBEAT_MS = 25000

// getSnapshot: async () => games[]; sent to each client on connect.
export function createWSServer(getSnapshot) {
  const wss = new WebSocketServer({ noServer: true })

  wss.on('connection', async (ws, req) => {
    const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress
    const who = `${ip} ${req.url}`
    const connectedAt = Date.now()

    ws.isAlive = true
    ws.on('pong', () => { ws.isAlive = true })

    console.log(`Client connected: ${who} (clients: ${wss.clients.size})`)
    ws.on('close', (code, reason) => {
      const secs = ((Date.now() - connectedAt) / 1000).toFixed(1)
      const why = ws.closedByServer ? 'server: no pong'
        : `code ${code}${reason?.length ? ` "${reason}"` : ''}`
      console.log(`Client disconnected: ${who} after ${secs}s (${why})`)
    })
    ws.on('error', err => console.error(`WS client error (${who}):`, err.message))

    try {
      const games = await getSnapshot()
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'games', data: games }))
      }
    } catch (err) {
      console.error('Snapshot failed:', err.message)
    }
  })

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.closedByServer = true
        ws.terminate()
        continue
      }
      ws.isAlive = false
      ws.ping()
    }
  }, HEARTBEAT_MS)
  wss.on('close', () => clearInterval(heartbeat))

  wss.broadcast = games => {
    const msg = JSON.stringify({ type: 'games', data: games })
    for (const client of wss.clients) {
      if (client.readyState === 1) client.send(msg)
    }
  }

  return wss
}

// routes: { '/crashx': wss, ... }; any other path goes to `fallback`.
export function routeUpgrades(server, routes, fallback) {
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://localhost')
    const wss = routes[pathname] ?? fallback
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req))
  })
}
