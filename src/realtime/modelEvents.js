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

/*
 * number:  the column sent in ids (null = no ids, the whole thing is refreshed)
 * located: the event goes to the row's location (its tills and the store admins), not the whole store
 * store:   the column holding the store (default store_id)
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
]

const ROWS = Symbol("syncRows")
const SOFT_DELETE = Symbol("syncSoftDelete")

/** One event per (store, location, action) for these rows. */
async function send(spec, rows, action, transaction) {
  const groups = new Map()
  for (const row of rows) {
    const storeId = row.get(spec.store || "store_id")
    if (!storeId) continue
    const locationId = spec.located ? row.get("location_id") || null : null
    const key = `${storeId}|${locationId}`
    if (!groups.has(key)) groups.set(key, { storeId, locationId, ids: [] })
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
        data: spec.data,
      },
      { transaction }
    )
  }
}

/** A soft delete (deleted_at set) counts as deleted. */
function updateAction(row) {
  return row.changed?.("deleted_at") && row.get("deleted_at") ? "deleted" : "updated"
}

function attributesOf(spec) {
  const list = ["id", spec.store || "store_id"]
  if (spec.number) list.push(spec.number)
  if (spec.located) list.push("location_id")
  return [...new Set(list)]
}

const safe = (spec, fn) => async (...args) => {
  try {
    await fn(...args)
  } catch (err) {
    logger.error(`Sync event ${spec.type} (hook) failed: ${err.message}`)
  }
}

let registered = false

export function registerModelEvents() {
  if (registered) return
  registered = true
  for (const spec of SPECS) {
    const { model } = spec
    model.addHook("afterCreate", "sync", safe(spec, (row, options) => send(spec, [row], "created", options.transaction)))
    model.addHook("afterUpdate", "sync", safe(spec, (row, options) => send(spec, [row], updateAction(row), options.transaction)))
    model.addHook("afterDestroy", "sync", safe(spec, (row, options) => send(spec, [row], "deleted", options.transaction)))
    model.addHook("afterBulkCreate", "sync", safe(spec, (rows, options) => send(spec, rows, "created", options.transaction)))

    // Bulk writes: read the rows the where matches before the write (nothing else changes).
    const capture = safe(spec, async (options) => {
      if (options.individualHooks) return // the per-row hooks above send them
      // A bulk update that sets deleted_at is a (soft) delete.
      options[SOFT_DELETE] = Boolean(options.attributes?.deleted_at)
      options[ROWS] = await model.findAll({
        where: options.where,
        attributes: attributesOf(spec),
        paranoid: false,
        // Left out = the transaction CLS carries (the one the write itself runs in).
        transaction: options.transaction,
      })
    })
    model.addHook("beforeBulkUpdate", "sync", capture)
    model.addHook("beforeBulkDestroy", "sync", capture)
    model.addHook(
      "afterBulkUpdate",
      "sync",
      safe(spec, (options) => {
        const rows = options[ROWS]
        if (!rows?.length) return
        return send(spec, rows, options[SOFT_DELETE] ? "deleted" : "updated", options.transaction)
      })
    )
    model.addHook(
      "afterBulkDestroy",
      "sync",
      safe(spec, (options) => {
        const rows = options[ROWS]
        if (rows?.length) return send(spec, rows, "deleted", options.transaction)
      })
    )
  }
}
