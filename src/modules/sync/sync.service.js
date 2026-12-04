/*
 * Real-time sync, the catch-up side: GET /sync/events?after=<seq> gives a till every event of its
 * store after the last one it handled, in seq order. The till saves last_seq once it has handled
 * them, and asks again (on start, after a reconnect, on a timer).
 *
 * reset: true = the events the till missed are gone (older than 14 days, or the store's data was
 * cleared): it does a full sync, then saves last_seq and carries on from there.
 */
import { Op } from "sequelize"
import { SyncEvent } from "./syncEvent.model.js"
import { Counter } from "../../shared/utils/counter.model.js"
import { scopeOf } from "../pos/posHistory.service.js"
import { AppError } from "../../shared/errors/AppError.js"

export const SYNC_KEEP_DAYS = 14
const DEFAULT_LIMIT = 200
const MAX_LIMIT = 500

function intParam(raw, name, { min = 0, max = Number.MAX_SAFE_INTEGER, fallback } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) throw new AppError(`${name} must be a whole number of ${min} or more`, 400)
  return Math.min(max, Math.max(min, Number(text)))
}

/** The store's last seq handed out (0 = none yet). */
export async function lastSeqOf(storeId) {
  const row = await Counter.findByPk(`sync_event:${storeId}`, { attributes: ["seq"] })
  return Number(row?.seq || 0)
}

export function publicEvent(row) {
  return {
    seq: row.seq,
    type: row.type,
    action: row.action,
    location: row.location_id_int ?? null,
    ids: row.ids ?? null,
    data: row.data ?? null,
    origin_device: row.origin_device_number ?? null,
    at: row.created_at,
  }
}

/**
 * The events after ?after= (default 0) the caller may see: a manager / cashier those of their
 * location and the store-wide ones; a store admin every one, or one location's with ?locationId=.
 * ?limit= 1–500 (default 200); has_more = ask again with after = last_seq.
 */
export async function eventsAfter(req) {
  const scope = await scopeOf(req)
  const after = intParam(req.query.after, "after", { fallback: 0 })
  const limit = intParam(req.query.limit, "limit", { min: 1, max: MAX_LIMIT, fallback: DEFAULT_LIMIT })
  // Read first: an event that commits after this is left for the next call (never skipped).
  const lastSeq = await lastSeqOf(scope.store_id)

  const reset = (extra = {}) => ({ reset: true, events: [], last_seq: lastSeq, has_more: false, ...extra })
  // Ahead of the store: the till's seq is from data that is gone (cleared / restored store).
  if (after > lastSeq) return reset()
  if (after === lastSeq) return { reset: false, events: [], last_seq: lastSeq, has_more: false }
  // The next event the till needs (after + 1) was deleted: it missed changes it can no longer get.
  const oldest = await SyncEvent.min("seq", { where: { store_id: scope.store_id } })
  if (oldest == null || Number(oldest) > after + 1) return reset()

  const where = { store_id: scope.store_id, seq: { [Op.gt]: after, [Op.lte]: lastSeq } }
  if (scope.location_id) where[Op.or] = [{ location_id: null }, { location_id: scope.location_id }]
  const rows = await SyncEvent.findAll({ where, order: [["seq", "ASC"]], limit: limit + 1 })
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  return {
    reset: false,
    events: page.map(publicEvent),
    // Every event up to here was looked at (those of other locations too): the till's new after.
    last_seq: hasMore ? page[page.length - 1].seq : lastSeq,
    has_more: hasMore,
  }
}

/** The server's sweep: events older than SYNC_KEEP_DAYS go, a few thousand at a time. */
export async function pruneSyncEvents(days = SYNC_KEEP_DAYS) {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
  let total = 0
  for (;;) {
    const removed = await SyncEvent.destroy({ where: { created_at: { [Op.lt]: cutoff } }, limit: 5000 })
    total += removed
    if (removed < 5000) return total
  }
}
