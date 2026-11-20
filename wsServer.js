import { WebSocketServer } from 'ws'

// getSnapshot: async () => games[]; sent to each client on connect.
export function createWSServer(getSnapshot) {
  const wss = new WebSocketServer({ noServer: true })

  wss.on('connection', async ws => {
    console.log('Client connected')
    ws.on('close', () => console.log('Client disconnected'))
    ws.on('error', err => console.error('WS client error:', err.message))

    try {
      const games = await getSnapshot()
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'games', data: games }))
      }
    } catch (err) {
      console.error('Snapshot failed:', err.message)
    }
  })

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
