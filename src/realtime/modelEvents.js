/*
 * Real-time sync, Phase 4: the events of these models are sent by Sequelize hooks, so every write of
 * a row sends one — whatever service or route made it (a sale changing a customer's udhaar, a
 * refund changing its batch, a dashboard edit). Writes inside a transaction wait for its commit and
 * merge into one event per type (publish.js); a row created and then updated in the same
 * transaction is one "created".
 *
 *   row.update / save / create / destroy        → the row's hooks
 *   Model.update / Model.destroy (bulk, where)  → the matching rows are read first (read only), then
 *                                                 one event for them after the write
 *   Model.bulkCreate                            → "created" for the rows made
 * Raw SQL (sequelize.query) sends nothing: publish() by hand there (e.g. store.reset).
 *
 * Phase 5 (security): the same hooks close sockets that must stop at once — a staff member
 * deactivated / deleted / signed out everywhere / moved, a session logged out, a till deactivated
 * or moved — once the change commits (socket.js kickUser / kickSession / kickDevice).
 */
import { logger } from "../config/logger.js"
import { publish } from "./publish.js"
import { Category } from "../modules/catalog/category.model.js"
import { StoreTax } from "../modules/taxes/storeTax.model.js"
import { PaymentSurcharge } from "../modules/surcharges/paymentSurcharge.model.js"
import { Customer } from "../modules/customers/customer.model.js"
import { Supplier } from "../modules/inventory/supplier.model.js"
import { Location } from "../modules/locations/location.model.js"
import { Store } from "../modules/stores/store.model.js"
import { Currency } from "../modules/stores/currency.model.js"
import { PaymentMethodTaxRate } from "../modules/stores/paymentMethodTaxRate.model.js"
import { Order } from "../modules/orders/order.model.js"
import { OrderRefund } from "../modules/orders/orderRefund.model.js"
import { RegisterSession } from "../modules/pos/registerSession.model.js"
import { StaffSession } from "../modules/pos/staffSession.model.js"
import { CashMovement } from "../modules/pos/cashMovement.model.js"
import { User } from "../modules/auth/user.model.js"
import { UserSession } from "../modules/auth/userSession.model.js"
import { PosDevice } from "../modules/pos/posDevice.model.js"
import { StoreLicense } from "../modules/stores/storeLicense.model.js"
import { Sequelize } from "sequelize"
import { kickDevice, kickSession, kickUser } from "./socket.js"


const STAFF_ROLES = new Set(["store_admin", "manager", "cashier"])

/*
 * number:  the column sent in ids (null = no ids, the whole thing is refreshed)
 * located: the event goes to the row's location (its tills and the store admins), not the whole store
 * store:   the column holding the store (default store_id)
 * include: (row) => false leaves a row out (e.g. users who are not store staff)
 * ignore:  an update that changes only these columns sends nothing (e.g. last_login_at)
 * watch:   an update sends something only when one of these columns changes
 * data / dataOf(row): the event's data
 * attrs:   more columns the bulk hooks need to read
 */
const SPECS = [
  { model: Category, type: "categories.changed", number: "category_number" },
  { model: StoreTax, type: "taxes.changed", number: "tax_number" },
  { model: PaymentSurcharge, type: "surcharges.changed", number: "surcharge_number" },
  { model: Customer, type: "customers.changed", number: "customer_number" },
  { model: Supplier, type: "suppliers.changed", number: "supplier_number" },
  { model: Location, type: "locations.changed", number: "location_id_int" },
  { model: Store, type: "store.settings.changed", number: null, store: "id", data: { part: "store" } },
  { model: Currency, type: "store.settings.changed", number: null, data: { part: "currency" } },
  { model: PaymentMethodTaxRate, type: "store.settings.changed", number: null, data: { part: "tax_rates" } },
  { model: Order, type: "orders.changed", number: "order_number", located: true },
  { model: OrderRefund, type: "refunds.changed", number: "refund_number", located: true },
  { model: RegisterSession, type: "batches.changed", number: "session_number", located: true },
  { model: StaffSession, type: "sessions.changed", number: "session_number", located: true },
  { model: CashMovement, type: "cash_movements.changed", number: "movement_number", located: true },
  // ---- Phase 5 ----
  {
    model: User,
    type: "staff.changed",
    number: "user_number",
    include: (row) => Boolean(row.get("store_id")) && STAFF_ROLES.has(row.get("role")),
    ignore: ["last_login_at", "updated_at"],
    attrs: ["role"],
  },
  {
    model: PosDevice,
    type: "devices.changed",
    number: "device_number",
    ignore: ["last_seen_at", "app_version", "platform", "updated_at"],
  },
  {
    model: StoreLicense,
    type: "license.changed",
    number: null,
    watch: ["status", "expires_at", "suspended_at", "revoked_at"],
    dataOf: (row) => ({ status: row.get("status"), expires_at: row.get("expires_at") }),
    attrs: ["status", "expires_at"],
  },
]

const ROWS = Symbol("syncRows")
const FIELDS = Symbol("syncFields")
const SOFT_DELETE = Symbol("syncSoftDelete")

/** One event per (store, location, data) for these rows. */
async function send(spec, rows, action, transaction) {
  const groups = new Map()
  for (const row of rows) {
    if (spec.include && !spec.include(row)) continue
    const storeId = row.get(spec.store || "store_id")
    if (!storeId) continue
    const locationId = spec.located ? row.get("location_id") || null : null
    const data = spec.dataOf ? spec.dataOf(row) : spec.data
    const key = `${storeId}|${locationId}|${JSON.stringify(data ?? null)}`
    if (!groups.has(key)) groups.set(key, { storeId, locationId, data, ids: [] })
    const number = spec.number ? row.get(spec.number) : null
    if (number != null) groups.get(key).ids.push(number)
  }
  for (const group of groups.values()) {
    await publish(
      {
        storeId: group.storeId,
        type: spec.type,
        action,
        locationId: group.locationId,
        ids: spec.number ? group.ids : undefined,
        data: group.data,
      },
      { transaction }
    )
  }
}

/** Does an update that changed these columns matter to the tills? */
function relevant(spec, fields) {
  if (!fields?.length) return true
  if (spec.watch) return fields.some((field) => spec.watch.includes(field))
  if (spec.ignore) return fields.some((field) => !spec.ignore.includes(field))
  return true
}

/** A soft delete (deleted_at set) counts as deleted. */
function updateAction(row) {
  return row.changed?.("deleted_at") && row.get("deleted_at") ? "deleted" : "updated"
}

function attributesOf(spec) {
  const list = ["id", spec.store || "store_id", ...(spec.attrs || [])]
  if (spec.number) list.push(spec.number)
  if (spec.located) list.push("location_id")
  return [...new Set(list)]
}

const safe = (label, fn) => async (...args) => {
  try {
    await fn(...args)
  } catch (err) {
    logger.error(`Sync hook ${label} failed: ${err.message}`)
  }
}

/** Runs fn once the transaction commits (never on a rollback); without one, now. */
function afterCommit(transaction, fn) {
  let tx = transaction !== undefined ? transaction : Sequelize._cls?.get("transaction")
  while (tx?.parent) tx = tx.parent
  if (tx && !tx.finished) tx.afterCommit(() => fn())
  else fn()
}

/** Reads the rows a bulk write's where matches, before the write (read only). */
function captureRows(model, attributes) {
  return async (options) => {
    if (options.individualHooks) return // the per-row hooks send them
    options[FIELDS] = Object.keys(options.attributes || {})
    options[SOFT_DELETE] = Boolean(options.attributes?.deleted_at)
    options[ROWS] = await model.findAll({
      where: options.where,
      attributes,
      paranoid: false,
      // Left out = the transaction CLS carries (the one the write itself runs in).
      transaction: options.transaction,
    })
  }
}

function addEventHooks(spec) {
  const { model } = spec
  const label = spec.type
  model.addHook("afterCreate", "sync", safe(label, (row, options) => send(spec, [row], "created", options.transaction)))
  model.addHook(
    "afterUpdate",
    "sync",
    safe(label, (row, options) => {
      if (!relevant(spec, row.changed() || [])) return
      return send(spec, [row], updateAction(row), options.transaction)
    })
  )
  model.addHook("afterDestroy", "sync", safe(label, (row, options) => send(spec, [row], "deleted", options.transaction)))
  model.addHook("afterBulkCreate", "sync", safe(label, (rows, options) => send(spec, rows, "created", options.transaction)))
  const capture = safe(label, captureRows(model, attributesOf(spec)))
  model.addHook("beforeBulkUpdate", "sync", capture)
  model.addHook("beforeBulkDestroy", "sync", capture)
  model.addHook(
    "afterBulkUpdate",
    "sync",
    safe(label, (options) => {
      const rows = options[ROWS]
      if (!rows?.length || !relevant(spec, options[FIELDS])) return
      return send(spec, rows, options[SOFT_DELETE] ? "deleted" : "updated", options.transaction)
    })
  )
  model.addHook(
    "afterBulkDestroy",
    "sync",
    safe(label, (options) => {
      const rows = options[ROWS]
      if (rows?.length) return send(spec, rows, "deleted", options.transaction)
    })
  )
}

// ---- Phase 5: sockets that must close at once ----

/** Why a staff member's change ends their connections (null = it does not). */
function staffKickReason(changed, values) {
  if (changed.includes("deleted_at") && values.deleted_at) return "Account deleted"
  if (changed.includes("is_active") && values.is_active === false) return "Account Suspended"
  if (changed.includes("token_version")) return "Session has ended. Sign in again."
  if (changed.includes("role") || changed.includes("location_id")) return "Your role or location changed. Sign in again."
  return null
}

function deviceKickReason(changed, values) {
  if (changed.includes("is_active") && values.is_active === false) return "POS device is deactivated"
  if (changed.includes("location_id")) return "POS device moved to another location. Sign in again."
  return null
}

function addKickHooks() {
  // Staff: one row (user.update) or many (User.update where, e.g. a location switched off).
  User.addHook(
    "afterUpdate",
    "sync-kick",
    safe("kick user", (row, options) => {
      const reason = staffKickReason(row.changed() || [], row.get())
      if (reason) afterCommit(options.transaction, () => kickUser(row.id, reason))
    })
  )
  User.addHook("beforeBulkUpdate", "sync-kick", safe("kick users", captureKick(User)))
  User.addHook(
    "afterBulkUpdate",
    "sync-kick",
    safe("kick users", (options) => {
      const reason = staffKickReason(options[KICK_FIELDS] || [], options[KICK_VALUES] || {})
      if (!reason) return
      for (const row of options[KICK_ROWS] || []) afterCommit(options.transaction, () => kickUser(row.id, reason))
    })
  )

  // A session logged out (revoked): only the connections of that session.
  const revoked = (changed, values) => changed.includes("revoked_at") && values.revoked_at
  UserSession.addHook(
    "afterUpdate",
    "sync-kick",
    safe("kick session", (row, options) => {
      if (revoked(row.changed() || [], row.get())) afterCommit(options.transaction, () => kickSession(row.id, "Signed out"))
    })
  )
  UserSession.addHook("beforeBulkUpdate", "sync-kick", safe("kick sessions", captureKick(UserSession)))
  UserSession.addHook(
    "afterBulkUpdate",
    "sync-kick",
    safe("kick sessions", (options) => {
      if (!revoked(options[KICK_FIELDS] || [], options[KICK_VALUES] || {})) return
      for (const row of options[KICK_ROWS] || []) afterCommit(options.transaction, () => kickSession(row.id, "Signed out"))
    })
  )

  // A till deactivated or moved.
  PosDevice.addHook(
    "afterUpdate",
    "sync-kick",
    safe("kick device", (row, options) => {
      const reason = deviceKickReason(row.changed() || [], row.get())
      if (reason) afterCommit(options.transaction, () => kickDevice(row.id, reason))
    })
  )
  PosDevice.addHook("beforeBulkUpdate", "sync-kick", safe("kick devices", captureKick(PosDevice)))
  PosDevice.addHook(
    "afterBulkUpdate",
    "sync-kick",
    safe("kick devices", (options) => {
      const reason = deviceKickReason(options[KICK_FIELDS] || [], options[KICK_VALUES] || {})
      if (!reason) return
      for (const row of options[KICK_ROWS] || []) afterCommit(options.transaction, () => kickDevice(row.id, reason))
    })
  )
}

const KICK_ROWS = Symbol("kickRows")
const KICK_FIELDS = Symbol("kickFields")
const KICK_VALUES = Symbol("kickValues")

/** Before a bulk update: the ids it touches and the values it sets (read only). */
function captureKick(model) {
  return async (options) => {
    if (options.individualHooks) return
    options[KICK_FIELDS] = Object.keys(options.attributes || {})
    options[KICK_VALUES] = { ...(options.attributes || {}) }
    options[KICK_ROWS] = await model.findAll({ where: options.where, attributes: ["id"], paranoid: false, transaction: options.transaction })
  }
}

let registered = false

export function registerModelEvents() {
  if (registered) return
  registered = true
  for (const spec of SPECS) addEventHooks(spec)
  addKickHooks()
}
