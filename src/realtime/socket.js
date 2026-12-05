/*
 * Real-time sync over Socket.IO (path /socket.io). A till connects with its access token and joins
 * its rooms; every event publish() saves goes out at once as one "sync" message (the same event as
 * GET /sync/events gives). The socket only makes it fast: a till that was offline still catches up
 * through GET /sync/events?after=, so a missed message never loses a change.
 *
 * Rooms:
 *   store:<storeId>     every connection of the store — store-wide events (location null)
 *   location:<locId>    a manager / cashier of that location, or a store admin who chose it
 *   admin:<storeId>     store admins without a chosen location — every location's events
 *   user:<userId>       one staff member's connections (kickUser)
 *   device:<deviceId>   one till's connections (kickDevice)
 *   session:<sid>       the connections of one sign-in (kickSession: that session logged out)
 *
 * Messages to the client:
 *   "hello" { last_seq, location, device }  right after connecting (catch up if last_seq is ahead)
 *   "sync"  { seq, type, action, location, ids, data, origin_device, at }
 *   "kicked" { reason }                     just before the server closes it (signed out / blocked)
 *
 * Monitoring: realtimeStats() (open sockets, stores, counters) — in GET /health (counts only) and a
 * log line every 5 minutes while anything is connected.
 *
 * One server process holds the sockets. Running several needs the Redis adapter (later).
 */
import { Server } from "socket.io"
import { logger } from "../config/logger.js"
import { socketAuth } from "./socketAuth.js"
import { lastSeqOf, publicEvent } from "../modules/sync/sync.service.js"
import { Location } from "../modules/locations/location.model.js"

let io = null

// Monitoring: counters since the server started, and since the last stats log line.
const STATS_LOG_MS = 5 * 60 * 1000
const fresh = () => ({ connects: 0, refused: 0, disconnects: 0, events: 0, messages: 0, kicks: 0 })
const totals = fresh()
let window5 = fresh()
let startedAt = null
let statsTimer = null
let peakSockets = 0

function count(name, by = 1) {
  totals[name] += by
  window5[name] += by
}

/** Open sockets now; how many stores they belong to; the counters (total and in the last log window). */
export function realtimeStats() {
  const stores = io ? [...io.of("/").adapter.rooms.keys()].filter((room) => room.startsWith("store:")).length : 0
  return {
    sockets: socketCount(),
    stores,
    peak_sockets: peakSockets,
    since: startedAt,
    totals: { ...totals },
    last_window: { ...window5, minutes: STATS_LOG_MS / 60000 },
  }
}

// One log line every 5 minutes while anything is connected or happened (silent when idle).
function logStats() {
  const stats = realtimeStats()
  const w = window5
  if (stats.sockets || w.connects || w.events || w.refused) {
    logger.info(
      `Realtime: ${stats.sockets} socket(s) in ${stats.stores} store(s) (peak ${peakSockets}); last ${STATS_LOG_MS / 60000} min: ` +
        `${w.events} event(s) → ${w.messages} message(s), ${w.connects} connect(s), ${w.disconnects} disconnect(s), ${w.refused} refused, ${w.kicks} kick(s)`
    )
  }
  window5 = fresh()
}

export function initSocket(httpServer, { corsOrigin = "*" } = {}) {
  io = new Server(httpServer, {
    path: "/socket.io",
    cors: { origin: corsOrigin },
    // A dead till (cable pulled, sleep) is noticed within ~45 s.
    pingInterval: 25000,
    pingTimeout: 20000,
  })
  startedAt = new Date().toISOString()
  io.use((socket, next) =>
    socketAuth(socket, (err) => {
      if (err) {
        count("refused")
        logger.debug(`Socket refused: ${err.message} (${err.data?.status})`)
      }
      next(err)
    })
  )
  statsTimer = setInterval(logStats, STATS_LOG_MS)
  statsTimer.unref()
  io.on("connection", async (socket) => {
    count("connects")
    peakSockets = Math.max(peakSockets, io.engine.clientsCount)
    const { storeId, locationId, userId, deviceId, deviceNumber, role, sessionId } = socket.data
    const rooms = [`store:${storeId}`, `user:${userId}`]
    rooms.push(locationId ? `location:${locationId}` : `admin:${storeId}`)
    if (deviceId) rooms.push(`device:${deviceId}`)
    if (sessionId) rooms.push(`session:${sessionId}`)
    socket.join(rooms)
    logger.debug(`Socket connected: ${role} ${userId}${deviceNumber ? ` on device ${deviceNumber}` : ""} (${io.engine.clientsCount} open)`)
    socket.on("disconnect", (reason) => {
      count("disconnects")
      logger.debug(`Socket closed: ${userId} (${reason})`)
    })
    try {
      const location = locationId ? await Location.findByPk(locationId, { attributes: ["location_id_int"] }) : null
      socket.emit("hello", { last_seq: await lastSeqOf(storeId), location: location?.location_id_int ?? null, device: deviceNumber })
    } catch (err) {
      logger.error(`Socket hello failed: ${err.message}`)
    }
  })
  logger.info("Real-time sync socket ready on /socket.io")
  return io
}

/** A saved sync_events row → the "sync" message, to the rooms that may see it. */
export function emitSyncEvent(row) {
  if (!io || !row) return
  const rooms = row.location_id ? [`location:${row.location_id}`, `admin:${row.store_id}`] : [`store:${row.store_id}`]
  // One message per socket even when it is in more than one of these rooms.
  const target = io.to(rooms)
  count("events")
  count("messages", roomsSize(rooms))
  target.emit("sync", publicEvent(row))
}

// How many sockets a message to these rooms reaches (each socket once).
function roomsSize(rooms) {
  const sockets = new Set()
  for (const room of rooms) for (const id of io.of("/").adapter.rooms.get(room) || []) sockets.add(id)
  return sockets.size
}

/** Closes every connection of a staff member (signed out, deactivated…); "kicked" goes first. */
export function kickUser(userId, reason = "Session has ended") {
  if (!io || !userId) return
  count("kicks", io.of("/").adapter.rooms.get(`user:${userId}`)?.size || 0)
  io.to(`user:${userId}`).emit("kicked", { reason })
  io.in(`user:${userId}`).disconnectSockets(true)
}

/** Closes the connections of one sign-in (that session logged out / revoked). */
export function kickSession(sessionId, reason = "Signed out") {
  if (!io || !sessionId) return
  count("kicks", io.of("/").adapter.rooms.get(`session:${sessionId}`)?.size || 0)
  io.to(`session:${sessionId}`).emit("kicked", { reason })
  io.in(`session:${sessionId}`).disconnectSockets(true)
}

/** Closes every connection of one till (device deactivated). */
export function kickDevice(deviceId, reason = "POS device is deactivated") {
  if (!io || !deviceId) return
  count("kicks", io.of("/").adapter.rooms.get(`device:${deviceId}`)?.size || 0)
  io.to(`device:${deviceId}`).emit("kicked", { reason })
  io.in(`device:${deviceId}`).disconnectSockets(true)
}

export function socketCount() {
  return io ? io.engine.clientsCount : 0
}

export async function closeSocket() {
  if (!io) return
  const server = io
  io = null
  clearInterval(statsTimer)
  await new Promise((resolve) => server.close(() => resolve()))
}
