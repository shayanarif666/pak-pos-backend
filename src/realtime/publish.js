/*
 * publish(): tell the tills that something changed. Called by a service right where it makes the
 * change. Inside a transaction (passed, or the one CLS carries) the event waits for the commit, so
 * a rolled back change never sends one, and several changes of one transaction (a sale of 10
 * products) become one event. Without a transaction it is saved at once.
 *
 * A bulk request (runBulk → batchEvents) gathers the events of all its items and saves them merged
 * at the end (and every 2 s while it runs): one event per kind of change instead of one per item.
 *
 * Saving: the store's next seq (counters, "sync_event:<storeId>") and the row in one small
 * transaction of its own. The counter row stays locked until that commit, so events become visible
 * in seq order and a till reading ?after= can never skip one that commits late.
 *
 * A failure here is logged and never fails the change itself: a till that misses an event still
 * catches up on its next full sync. Once saved, the event goes out on the socket (realtime/socket.js)
 * to the tills that are connected; the others get it from GET /sync/events when they come back.
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { Op, Sequelize } from "sequelize"
import { sequelize } from "../db/sequelize.js"
import { logger } from "../config/logger.js"
import { getNextSequence } from "../shared/utils/counter.util.js"
import { SyncEvent } from "../modules/sync/syncEvent.model.js"
import { Product } from "../modules/catalog/product.model.js"
import { Location } from "../modules/locations/location.model.js"
import { PosDevice } from "../modules/pos/posDevice.model.js"
import { assertEvent, MAX_EVENT_IDS } from "./events.js"
import { currentOrigin } from "./requestContext.js"
import { emitSyncEvent } from "./socket.js"

const PENDING = Symbol("syncEvents")
// A bulk request (runBulk) saves each item in its own transaction: its events gather here and go
// as one merged event per kind — at the end, or every BATCH_FLUSH_MS while a long one runs.
const batchStorage = new AsyncLocalStorage()
const BATCH_FLUSH_MS = 2000
// Outside any transaction CLS may still carry: queries here pass transaction: null on purpose.
const OWN = { transaction: null }

/**
 * event: {
 *   storeId (UUID), type (events.js), action = "updated" | "created" | "deleted",
 *   locationId (UUID; null = the whole store), data (small JSON, e.g. { kind: "bulk" }),
 *   ids (numbers, sent as they are) and / or productIds (product or variant UUIDs → product numbers),
 * }
 * options.transaction: the transaction making the change; left out = the one CLS carries, if any.
 */
export async function publish(event, { transaction } = {}) {
  try {
    const action = event.action || "updated"
    assertEvent(event.type, action)
    if (!event.storeId) throw new Error(`Sync event ${event.type} without storeId`)
    const origin = currentOrigin()
    const entry = {
      storeId: event.storeId,
      type: event.type,
      action,
      locationId: event.locationId || null,
      data: event.data || null,
      ids: new Set((event.ids || []).filter((id) => id != null).map(Number)),
      productIds: new Set((event.productIds || []).filter(Boolean)),
      originDeviceId: event.originDeviceId !== undefined ? event.originDeviceId : origin.deviceId,
      actorId: event.actorId !== undefined ? event.actorId : origin.actorId,
      batch: batchStorage.getStore() || null,
    }
    let tx = transaction !== undefined ? transaction : Sequelize._cls?.get("transaction")
    while (tx?.parent) tx = tx.parent // a savepoint: the real commit is its parent's
    if (tx && !tx.finished) {
      queue(tx, entry)
      return null
    }
    if (entry.batch && !entry.batch.closed) {
      await addToBatch(entry.batch, entry)
      return null
    }
    return await saveEvent(entry)
  } catch (err) {
    logger.error(`Sync event ${event?.type} not published: ${err.message}`)
    return null
  }
}

function queue(tx, entry) {
  let pending = tx[PENDING]
  if (!pending) {
    pending = tx[PENDING] = new Map()
    tx.afterCommit(async () => {
      dropUpdatesOfCreated(pending)
      for (const one of pending.values()) {
        if (one.batch && !one.batch.closed) {
          await addToBatch(one.batch, one)
          continue
        }
        try {
          await saveEvent(one)
        } catch (err) {
          logger.error(`Sync event ${one.type} not published: ${err.message}`)
        }
      }
    })
  }
  merge(pending, entry)
}

// One event per store / type / action / location / till / data: the ids add up.
function merge(pending, entry) {
  const key = [entry.storeId, entry.type, entry.action, entry.locationId, entry.originDeviceId, JSON.stringify(entry.data)].join("|")
  const same = pending.get(key)
  if (!same) return pending.set(key, entry)
  for (const id of entry.ids) same.ids.add(id)
  for (const id of entry.productIds) same.productIds.add(id)
}

/**
 * Runs fn (a bulk request's loop) with its events gathered: 1000 products repriced = one
 * products.changed, not 1000. Nested calls join the outer batch.
 */
export async function batchEvents(fn) {
  if (batchStorage.getStore()) return fn()
  const batch = { pending: new Map(), flushedAt: Date.now(), closed: false, chain: Promise.resolve() }
  try {
    return await batchStorage.run(batch, fn)
  } finally {
    batch.closed = true
    await flushBatch(batch)
  }
}

async function addToBatch(batch, entry) {
  merge(batch.pending, entry)
  // A long bulk request: what it changed so far goes out now (the tills do not wait a minute).
  if (Date.now() - batch.flushedAt >= BATCH_FLUSH_MS) await flushBatch(batch)
}

// Saves the gathered events in order; one flush at a time.
function flushBatch(batch) {
  batch.chain = batch.chain.then(async () => {
    const pending = batch.pending
    batch.pending = new Map()
    batch.flushedAt = Date.now()
    dropUpdatesOfCreated(pending)
    for (const one of pending.values()) {
      try {
        await saveEvent(one)
      } catch (err) {
        logger.error(`Sync event ${one.type} not published: ${err.message}`)
      }
    }
  })
  return batch.chain
}

/**
 * A row created and then updated in the same transaction (an order saved, then its totals) is one
 * "created": its ids leave the matching "updated" event, which goes when nothing is left in it.
 */
function dropUpdatesOfCreated(pending) {
  const sameEvent = (entry) => [entry.storeId, entry.type, entry.locationId, entry.originDeviceId, JSON.stringify(entry.data)].join("|")
  const created = new Map()
  for (const entry of pending.values()) {
    if (entry.action === "created") created.set(sameEvent(entry), entry)
  }
  for (const [key, entry] of pending) {
    if (entry.action !== "updated") continue
    const made = created.get(sameEvent(entry))
    if (!made) continue
    // No ids (the whole thing, e.g. store settings): the "created" one already says it.
    if (!entry.ids.size && !entry.productIds.size) {
      pending.delete(key)
      continue
    }
    for (const id of made.ids) entry.ids.delete(id)
    for (const id of made.productIds) entry.productIds.delete(id)
    if (!entry.ids.size && !entry.productIds.size) pending.delete(key)
  }
}

/** Product / variant UUIDs → their product numbers (a variant → its product's). */
async function productNumbers(uuids) {
  if (!uuids.length) return []
  const rows = await Product.findAll({ where: { id: { [Op.in]: uuids } }, attributes: ["id", "product_number", "parent_product_id"], ...OWN })
  const numbers = rows.filter((row) => row.product_number != null).map((row) => row.product_number)
  const parentIds = [...new Set(rows.filter((row) => row.product_number == null && row.parent_product_id).map((row) => row.parent_product_id))]
  if (parentIds.length) {
    const parents = await Product.findAll({ where: { id: { [Op.in]: parentIds } }, attributes: ["product_number"], ...OWN })
    numbers.push(...parents.map((row) => row.product_number).filter((n) => n != null))
  }
  return numbers
}

async function saveEvent(entry) {
  const named = entry.ids.size + entry.productIds.size
  const numbers = new Set([...entry.ids, ...(await productNumbers([...entry.productIds]))])
  // Rows were named but none is left (e.g. removed in the meantime): nothing to tell.
  if (named && !numbers.size) return null
  const sorted = [...numbers].sort((a, b) => a - b)
  const location = entry.locationId ? await Location.findByPk(entry.locationId, { attributes: ["location_id_int"], ...OWN }) : null
  const device = entry.originDeviceId ? await PosDevice.findByPk(entry.originDeviceId, { attributes: ["device_number"], ...OWN }) : null

  const row = await sequelize.transaction(async (transaction) => {
    const seq = await getNextSequence(`sync_event:${entry.storeId}`, transaction)
    return SyncEvent.create(
      {
        store_id: entry.storeId,
        seq,
        type: entry.type,
        action: entry.action,
        location_id: entry.locationId,
        location_id_int: location?.location_id_int ?? null,
        // No rows named = the whole type; too many to list = the whole type too.
        ids: !named || sorted.length > MAX_EVENT_IDS ? null : sorted,
        data: entry.data,
        origin_device_id: entry.originDeviceId,
        origin_device_number: device?.device_number ?? null,
        actor_id: entry.actorId,
      },
      { transaction }
    )
  })
  // Saved (committed): now the connected tills hear it.
  try {
    emitSyncEvent(row)
  } catch (err) {
    logger.error(`Sync event ${row.seq} not sent on the socket: ${err.message}`)
  }
  return row
}
