import { connectMongo } from './mongo.js'

// Builds a poller that saves new games from `game.fetchHistory` into `game.collection`.
export function createPoller(game) {
  // Highest gameId stored so far, kept in memory to avoid a DB read every poll.
  let latestGameId = null
  // Games saved without a hash; filled in once the hash shows up on the page.
  const missingHash = new Set()

  async function loadLatestGameId(collection) {
    const [latest] = await collection
      .find({}, { projection: { gameId: 1 } })
      .sort({ gameId: -1 })
      .limit(1)
      .toArray()
    latestGameId = latest ? Number(latest.gameId) : 0
  }

  async function fillMissingHashes(collection, list) {
    for (const g of list) {
      if (!g.hash || !missingHash.has(g.gameId)) continue
      await collection.updateOne({ gameId: g.gameId, hash: null }, { $set: { hash: g.hash } })
      missingHash.delete(g.gameId)
    }
  }

  return async function pollAndSave(onNewGames) {
    const collection = (await connectMongo()).collection(game.collection)
    const list = await game.fetchHistory() // sorted oldest -> newest

    if (latestGameId === null) await loadLatestGameId(collection)
    if (missingHash.size) await fillMissingHashes(collection, list)

    const newGames = list
      .filter(g => g.gameId > latestGameId)
      .map(g => ({
        gameId: g.gameId,
        rate: g.rate,
        hash: g.hash ?? null,
        createdAt: Date.now()
      }))

    if (!newGames.length) return

    for (const g of newGames) if (!g.hash) missingHash.add(g.gameId)

    try {
      await collection.insertMany(newGames, { ordered: false })
    } catch (err) {
      if (err.code !== 11000) throw err
      // Duplicates mean our cached id was stale; resync from the DB.
      await loadLatestGameId(collection)
      onNewGames(newGames)
      return
    }

    latestGameId = newGames[newGames.length - 1].gameId
    onNewGames(newGames)
  }
}

// Latest `limit` games, oldest -> newest
export async function getLatestGames(collectionName, limit = 10) {
  const collection = (await connectMongo()).collection(collectionName)
  const games = await collection
    .find({})
    .sort({ gameId: -1 })
    .limit(limit)
    .toArray()

  return games.reverse()
}
