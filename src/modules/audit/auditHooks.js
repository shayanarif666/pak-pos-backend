/*
 * Audit logs of everything that has no writeAudit() of its own: products, stock, transfers, staff,
 * customers, discounts, taxes, settings, stores, licenses… Sequelize hooks see every write of the
 * rows below, whatever service or route made it, so a new screen or endpoint is audited too.
 *
 * While a request runs its changes gather in a buffer; when the response is sent they are written:
 *   - one entry per record, whatever number of saves it took, with only the fields that changed
 *     (before_data / after_data) and a note a person can read ("Pepsi (#1): selling price 130 → 140")
 *   - rows inside a record (locations, tiers, transfer lines) are part of that record's entry
 *   - a change inside a transaction counts once it commits; a rolled back one leaves nothing
 *   - more than GROUP_OVER records changed the same way in one request are one entry listing them
 *
 * Requests that already write their own entry (sales, refunds, batches, clock in / out…) are left
 * out in RULES, so nothing is logged twice. Raw SQL and work outside a request (license sweep) do
 * not come here: call writeAudit() there.
 */
import { Op, Sequelize } from "sequelize"
import { logger } from "../../config/logger.js"
import { currentRequest } from "../../realtime/requestContext.js"
import { isSensitiveKey, writeAudits } from "../../shared/utils/audit.util.js"
import { Address } from "../addresses/address.model.js"
import { User } from "../auth/user.model.js"
import { Billing } from "../billings/billing.model.js"
import { Cart } from "../carts/cart.model.js"
import { CartItem } from "../carts/cartItem.model.js"
import { CategoryLocation, ProductLocation } from "../catalog/catalogLocation.model.js"
import { Category } from "../catalog/category.model.js"
import { Product } from "../catalog/product.model.js"
import { ProductBulkTier } from "../catalog/productBulkTier.model.js"
import { ProductStock } from "../catalog/productStock.model.js"
import { StockLot } from "../catalog/stockLot.model.js"
import { Coupon } from "../coupons/coupon.model.js"
import { Customer } from "../customers/customer.model.js"
import { BulkDiscount, BulkDiscountTier } from "../discounts/bulkDiscount.model.js"
import { BundleDiscount } from "../discounts/bundleDiscount.model.js"
import { BundleDiscountProduct } from "../discounts/bundleDiscountProduct.model.js"
import { BundleDiscountReward } from "../discounts/bundleDiscountReward.model.js"
import { OrderDiscount } from "../discounts/orderDiscount.model.js"
import { StockMovement } from "../inventory/stockMovement.model.js"
import { StockTransfer } from "../inventory/stockTransfer.model.js"
import { StockTransferItem } from "../inventory/stockTransferItem.model.js"
import { Supplier } from "../inventory/supplier.model.js"
import { SupplierLocation } from "../inventory/supplierLocation.model.js"
import { Location } from "../locations/location.model.js"
import { Offer } from "../offers/offer.model.js"
import { OfferLocation } from "../offers/offerLocation.model.js"
import { OfferTarget } from "../offers/offerTarget.model.js"
import { Order } from "../orders/order.model.js"
import { Payment } from "../payments/payment.model.js"
import { Receipt } from "../payments/receipt.model.js"
import { Plan } from "../plans/plan.model.js"
import { ApprovalRequest } from "../pos/approvalRequest.model.js"
import { PosDevice } from "../pos/posDevice.model.js"
import { Review } from "../reviews/review.model.js"
import { Currency } from "../stores/currency.model.js"
import { PaymentMethodTaxRate } from "../stores/paymentMethodTaxRate.model.js"
import { ShippingRule } from "../stores/shippingRule.model.js"
import { Store } from "../stores/store.model.js"
import { StoreBanner } from "../stores/storeBanner.model.js"
import { StoreLicense } from "../stores/storeLicense.model.js"
import { StoreTheme } from "../stores/storeTheme.model.js"
import { WebsiteContent } from "../stores/websiteContent.model.js"
import { PaymentSurcharge } from "../surcharges/paymentSurcharge.model.js"
import { StoreTax, StoreTaxProduct } from "../taxes/storeTax.model.js"
import { PRODUCT_VARIANT_LABEL } from "./auditLabels.js"

const GROUP_OVER = 20
const MAX_CHILD_ROWS = 100
const MAX_NOTE = 500

/*
 * number: the short number people know the record by; name: the column(s) of its name
 * ignore: columns that are derived or only bookkeeping (a save of only these writes no entry)
 * only:   an update counts only for these columns
 * quiet:  audited only where a rule in RULES asks for it
 */
const SPECS = [
  { model: Product, one: "product", number: "product_number", name: "title", label: PRODUCT_VARIANT_LABEL, ignore: ["slug", "total_price_each_unit", "total_pack_price"] },
  { model: ProductStock, one: "stock", ignore: ["unit_sold"] },
  { model: StockLot, one: "stock lot", number: "lot_number", ignore: ["qty"] },
  { model: Category, one: "category", number: "category_number", name: "name", ignore: ["slug"] },
  { model: Supplier, one: "supplier", number: "supplier_number", name: "name" },
  { model: Customer, one: "customer", number: "customer_number", name: "name" },
  { model: Location, one: "location", number: "location_id_int", name: "name" },
  { model: User, one: "staff member", number: "user_number", name: "name", ignore: ["last_login_at", "refresh_token_hash", "token_version"] },
  { model: PosDevice, one: "POS device", number: "device_number", name: "name", ignore: ["last_seen_at", "app_version", "platform"] },
  { model: OrderDiscount, one: "order discount", number: "discount_number", name: "name" },
  { model: BulkDiscount, one: "bulk discount", number: "bulk_number", name: "name" },
  { model: BundleDiscount, one: "bundle discount", number: "bundle_number", name: "name" },
  { model: Offer, one: "offer", number: "offer_number", name: "name" },
  { model: Coupon, one: "coupon", name: "code", ignore: ["used_count"] },
  { model: StoreTax, one: "tax", number: "tax_number", name: "name" },
  { model: PaymentSurcharge, one: "payment surcharge", number: "surcharge_number", name: "method" },
  { model: PaymentMethodTaxRate, one: "payment tax rate", name: "payment_method" },
  { model: Currency, one: "currency", name: "code" },
  { model: Store, one: "store", number: "store_id_int", name: "name", store: "id" },
  { model: StoreTheme, one: "store theme" },
  { model: WebsiteContent, one: "website content" },
  { model: ShippingRule, one: "shipping rule" },
  { model: StoreBanner, one: "banner", name: "heading" },
  { model: StoreLicense, one: "license", ignore: ["device_uuids", "device_id"] },
  { model: Billing, one: "billing" },
  { model: Address, one: "address", name: "name" },
  { model: Cart, one: "cart" },
  { model: StockMovement, one: "stock movement", number: "movement_number", ignore: ["lots", "lot_id", "unit_sold", "qty_after"], quiet: true },
  { model: StockTransfer, one: "stock transfer", number: "transfer_number", quiet: true },
  { model: Order, one: "order", number: "order_number", only: ["customer_id"], quiet: true },
  { model: Payment, one: "payment", number: "transaction_number", ignore: ["raw_payload", "idempotency_key"], quiet: true },
  { model: Receipt, one: "receipt", number: "receipt_number", quiet: true },
  { model: Review, one: "review", quiet: true },
  { model: ApprovalRequest, one: "approval request", name: "type", quiet: true },
]

/* Rows that belong to a record: listed in its entry under `field`. */
const CHILDREN = [
  { model: ProductLocation, parent: Product, key: "product_id", field: "locations", show: ["location_id"] },
  { model: ProductBulkTier, parent: Product, key: "product_id", field: "bulk_tiers", show: ["min_qty", "discount_type", "discount_value"] },
  { model: CategoryLocation, parent: Category, key: "category_id", field: "locations", show: ["location_id"] },
  { model: SupplierLocation, parent: Supplier, key: "supplier_id", field: "locations", show: ["location_id"] },
  { model: OfferLocation, parent: Offer, key: "offer_id", field: "locations", show: ["location_id"] },
  { model: OfferTarget, parent: Offer, key: "offer_id", field: "targets", show: ["product_id", "category_id", "free_product_id", "promo_price", "promo_pack_price", "sale_unit"] },
  { model: StoreTaxProduct, parent: StoreTax, key: "tax_id", field: "products", show: ["product_id"] },
  { model: BulkDiscountTier, parent: BulkDiscount, key: "bulk_id", field: "tiers", show: ["min_qty", "discount_type", "discount_value"] },
  { model: BundleDiscountProduct, parent: BundleDiscount, key: "bundle_id", field: "products", show: ["product_id", "qty", "sale_unit"] },
  { model: BundleDiscountReward, parent: BundleDiscount, key: "bundle_id", field: "rewards", show: ["product_id", "qty", "sale_unit"] },
  { model: StockTransferItem, parent: StockTransfer, key: "transfer_id", field: "items", number: "item_number", show: ["product_id", "to_location_id", "qty", "received_qty", "loss_reason_note", "status"] },
  { model: CartItem, parent: Cart, key: "cart_id", field: "items", show: ["product_id", "quantity", "weight"] },
]

const tableOf = (model) => String(model.getTableName())
const SPEC_OF = new Map(SPECS.map((spec) => [spec.model, spec]))
const NORMAL = new Set(SPECS.filter((spec) => !spec.quiet).map((spec) => tableOf(spec.model)))
const NONE = new Set()
const only = (...tables) => new Set(tables)

/*
 * What a request audits here, first match wins; no match = every record that is not quiet.
 * NONE = the service writes its own entry.
 */
const RULES = [
  ["*", /^\/auth\/(login|logout|refresh|pin)(\/|$)/, NONE],
  ["*", /^\/auth\/register-customer$/, only("customers")],
  ["POST", /^\/orders\/[^/]+\/payments$/, only("payments")],
  ["PATCH", /^\/orders\/bulk$/, only("orders")],
  ["*", /^\/orders(\/|$)/, NONE],
  ["*", /^\/payments(\/|$)/, only("payments")],
  ["*", /^\/receipts(\/|$)/, only("receipts")],
  ["*", /^\/customers\/payments(\/|$)/, NONE],
  ["*", /^\/(register-sessions|batches|staff-sessions|cash-movements|plans|store-backups|sync)(\/|$)/, NONE],
  ["POST", /^\/reviews$/, only("reviews")],
  ["*", /^\/reviews(\/|$)/, NONE],
  ["POST", /^\/approval-requests$/, only("approval_requests")],
  ["*", /^\/approval(s|-requests)(\/|$)/, NONE],
  // A restore writes its own entry.
  ["*", /^\/deleted-items(\/|$)/, NONE],
  // Registering a store makes its location, admin, license and settings too: one entry.
  ["POST", /^\/admin\/stores$/, only("stores")],
  ["*", /^\/admin\/(data|stores\/[^/]+\/data)(\/|$)/, NONE],
  ["*", /^\/admin\/licenses\/[^/]+\/(renew|extend|suspend|activate)$/, NONE],
  ["*", /^\/licenses(\/|$)/, only("pos_devices")],
  ["*", /^\/currency$/, only("currencies")],
  ["*", /^\/stock-movements(\/|$)/, only("stock_movements")],
  ["*", /^\/stock-transfers(\/|$)/, only("stock_transfers")],
]

export function auditedTables(method, url) {
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return NONE
  const path = url.split("?")[0].toLowerCase().replace(/^\/api(\/v\d+)?/, "").replace(/\/+$/, "")
  const rule = RULES.find(([verb, pattern]) => (verb === "*" || verb === method) && pattern.test(path))
  return rule ? rule[2] : NORMAL
}

// ---- Reading a change ----

const HIDDEN = new Set(["id", "store_id", "store_id_int", "location_id_int", "default_location_id_int", "created_at", "updated_at", "deleted_at", "created_by"])

/** A column's value as it goes in the entry: "130.00" → 130, 1 → true, JSON text → its data. */
function plain(model, field, value) {
  if (value === undefined || value === null || value === "") return null
  const type = model.rawAttributes[field]?.type?.key
  if (type === "DECIMAL") return Number.isNaN(Number(value)) ? value : Number(value)
  if (type === "BOOLEAN") return Boolean(Number(value))
  if (type === "JSON" && typeof value === "string") {
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }
  if (type === "DATE") {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  return value
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

function hides(spec, field) {
  if (HIDDEN.has(field) || field === spec.number || spec.ignore?.includes(field)) return true
  return Boolean(spec.only) && !spec.only.includes(field)
}

function visible(spec, values) {
  const out = {}
  for (const field of Object.keys(spec.model.rawAttributes)) {
    if (hides(spec, field)) continue
    const value = plain(spec.model, field, values[field])
    if (value !== null) out[field] = value
  }
  return out
}

/** An update's changed columns: { before, after } (a password keeps only that it changed). */
function changes(spec, fields, previous, next) {
  const before = {}
  const after = {}
  for (const field of fields) {
    if (!spec.model.rawAttributes[field] || hides(spec, field)) continue
    before[field] = plain(spec.model, field, previous[field])
    after[field] = plain(spec.model, field, next[field])
  }
  return { before, after }
}

// ---- The request's buffer ----

function context(table) {
  const current = currentRequest()
  const req = current?.req
  if (!req) return null
  if (!current.auditTables) current.auditTables = auditedTables(req.method, req.originalUrl)
  return current.auditTables.has(table) ? current : null
}

/** Runs fn when all of the transaction is saved: a savepoint waits for the one around it. */
function whenSaved(transaction, fn) {
  const tx = transaction !== undefined ? transaction : Sequelize._cls?.get("transaction")
  if (!tx || tx.finished) return fn()
  tx.afterCommit(() => (tx.parent && !tx.parent.finished ? whenSaved(tx.parent, fn) : fn()))
}

function add(current, change, transaction) {
  change.at = new Date()
  if (current.by) change.by = current.by
  whenSaved(transaction, () => {
    const res = current.req.res
    if (!current.audit) {
      current.audit = []
      res.once("finish", () => flush(current))
      res.once("close", () => flush(current))
    }
    current.audit.push(change)
    // The caller hung up but the work went on: no "finish" is coming.
    if (res.writableFinished || res.destroyed) setImmediate(() => flush(current))
  })
}

const safe = (label, fn) => async (...args) => {
  try {
    await fn(...args)
  } catch (err) {
    logger.error(`Audit of ${label} failed: ${err.message}`)
  }
}

const ROWS = Symbol("auditRows")
const VALUES = Symbol("auditValues")

function hook(model, { created, updated, deleted }) {
  const table = tableOf(model)
  const parent = CHILDREN.find((child) => child.model === model)?.parent
  const active = () => context(parent ? tableOf(parent) : table)
  const on = (name, fn) =>
    model.addHook(name, "audit", safe(table, (first, second) => {
      const current = active()
      if (current) return fn(current, first, second)
    }))

  on("afterCreate", (current, row, options) => created(current, { ...row.dataValues }, options.transaction))
  on("afterBulkCreate", (current, rows, options) => {
    for (const row of rows) created(current, { ...row.dataValues }, options.transaction)
  })
  on("afterUpdate", (current, row, options) => {
    const fields = row.changed() || []
    const previous = Object.fromEntries(fields.map((field) => [field, row.previous(field)]))
    if (fields.length) updated(current, { ...row.dataValues }, fields, previous, options.transaction)
  })
  on("afterDestroy", (current, row, options) => deleted(current, { ...row.dataValues }, options.transaction))
  // Model.update / Model.destroy with a where: the rows as they were, read before the write.
  const capture = async (current, options) => {
    if (options.individualHooks) return
    options[VALUES] = { ...(options.attributes || {}) }
    options[ROWS] = (await model.findAll({ where: options.where, transaction: options.transaction })).map((row) => ({ ...row.dataValues }))
  }
  on("beforeBulkUpdate", capture)
  on("beforeBulkDestroy", capture)
  on("afterBulkUpdate", (current, options) => {
    const values = options[VALUES] || {}
    for (const row of options[ROWS] || []) updated(current, { ...row, ...values }, Object.keys(values), row, options.transaction)
  })
  on("afterBulkDestroy", (current, options) => {
    for (const row of options[ROWS] || []) deleted(current, row, options.transaction)
  })
}

function hookRecord(spec) {
  const entry = (action, values, data) => ({ spec, id: values.id, action, values, before: {}, after: {}, ...data })
  hook(spec.model, {
    created: (current, values, tx) => add(current, entry("create", values, { after: visible(spec, values) }), tx),
    deleted: (current, values, tx) => add(current, entry("delete", values, { before: visible(spec, values) }), tx),
    updated: (current, values, fields, previous, tx) => {
      // Soft delete: deleted_at set; a product (no deleted_at of its own) is switched off instead.
      const switchedOff = spec.model === Product && current.req.method === "DELETE" && fields.includes("is_active") && !values.is_active
      if ((fields.includes("deleted_at") && values.deleted_at) || switchedOff) {
        return add(current, entry("delete", values, { before: visible(spec, { ...values, ...previous }) }), tx)
      }
      add(current, entry("update", values, changes(spec, fields, previous, values)), tx)
    },
  })
}

function hookChild(child) {
  const spec = SPEC_OF.get(child.parent)
  const shape = (values) => {
    const out = {}
    for (const field of child.show) {
      const value = plain(child.model, field, values[field])
      if (value !== null) out[field] = value
    }
    return out
  }
  const change = (values, children) => ({ spec, id: values[child.key], action: "update", values: null, before: {}, after: {}, children: { field: child.field, ...children } })
  hook(child.model, {
    created: (current, values, tx) => add(current, change(values, { added: shape(values) }), tx),
    deleted: (current, values, tx) => add(current, change(values, { removed: shape(values) }), tx),
    updated: (current, values, fields, previous, tx) => {
      const own = changes({ model: child.model }, fields.filter((field) => child.show.includes(field)), previous, values)
      const prefix = child.number ? `${child.field.replace(/s$/, "")} ${values[child.number]}` : child.field
      const named = (data) => Object.fromEntries(Object.entries(data).map(([field, value]) => [`${prefix} ${field}`, value]))
      const row = change(values, null)
      delete row.children
      add(current, { ...row, before: named(own.before), after: named(own.after), statusOnly: own.after.status || null }, tx)
    },
  })
}

// ---- Writing the entries ----

/** All changes of one record in the request → one: first values before, last values after. */
export function mergeChanges(changeList) {
  const records = new Map()
  for (const change of changeList) {
    const key = `${tableOf(change.spec.model)}:${change.id}`
    let record = records.get(key)
    if (!record) {
      record = { spec: change.spec, id: change.id, action: null, values: null, before: {}, after: {}, children: {}, statuses: new Set(), at: change.at }
      records.set(key, record)
    }
    if (change.by) record.by = change.by
    if (change.values) record.values = { ...record.values, ...change.values }
    if (change.statusOnly) record.statuses.add(change.statusOnly)
    if (change.children) {
      const { field, added, removed } = change.children
      record.children[field] ||= { added: [], removed: [] }
      if (added) record.children[field].added.push(added)
      if (removed) record.children[field].removed.push(removed)
    }
    if (change.action === "create") {
      record.action = "create"
      record.after = { ...record.after, ...change.after }
    } else if (change.action === "delete") {
      // Made and removed in the same request: nothing happened.
      record.action = record.action === "create" ? "nothing" : "delete"
      record.before = { ...change.before, ...record.before }
      record.after = {}
    } else if (record.action === "delete" || record.action === "nothing") {
      continue
    } else {
      record.action ||= "update"
      for (const [field, value] of Object.entries(change.before)) if (!(field in record.before)) record.before[field] = value
      Object.assign(record.after, change.after)
    }
  }
  return [...records.values()].filter(settle)
}

const sorted = (rows) => rows.map((row) => JSON.stringify(row)).sort()

function settle(record) {
  if (record.action === "nothing") return false
  if (record.action !== "delete") {
    for (const [field, { added, removed }] of Object.entries(record.children)) {
      if (same(sorted(added), sorted(removed))) continue
      record.after[field] = added
      if (record.action !== "create") record.before[field] = removed
    }
  }
  if (record.action === "create") {
    record.before = null
    for (const [field, value] of Object.entries(record.after)) if (value === null) delete record.after[field]
    return true
  }
  if (record.action === "delete") {
    record.after = null
    return true
  }
  for (const field of Object.keys(record.after)) {
    if (!same(record.before[field], record.after[field])) continue
    delete record.before[field]
    delete record.after[field]
  }
  if (!Object.keys(record.after).length) return false
  if (record.statuses.size === 1 && record.statuses.has("cancelled")) record.action = "cancel"
  return true
}

/** Stock lines that only repeat another entry of the request. */
function dropRepeats(records) {
  const table = (record) => tableOf(record.spec.model)
  const place = (record) => `${record.values?.product_id}|${record.values?.location_id}`
  const made = new Map(records.filter((row) => table(row) === "products" && row.action === "create").map((row) => [row.id, row]))
  const stocks = new Map(records.filter((row) => table(row) === "product_stocks").map((row) => [place(row), row]))
  const deletedLots = new Set(records.filter((row) => table(row) === "stock_lots" && row.action === "delete").map(place))
  return records.filter((record) => {
    if (table(record) === "product_stocks") {
      const product = made.get(record.values?.product_id)
      if (product) {
        // The opening stock of a new product is part of "product added".
        const { location_id, qty } = record.values
        ;(product.after.opening_stock ||= []).push({ location_id, qty: Number(qty) || 0 })
        return false
      }
      return record.action === "delete" || !deletedLots.has(place(record))
    }
    if (table(record) === "stock_lots") {
      const stock = stocks.get(place(record))
      if (made.has(record.values?.product_id)) return false
      // Only what the stock entry does not say: one lot removed or its expiry changed.
      if (record.action === "create") return !stock
      if (record.action === "delete") return stock?.action !== "delete"
      return !(stock && "expiry_date" in (stock.after || {}))
    }
    return true
  })
}

const REFS = [
  { model: Location, fields: ["location_id", "from_location_id", "to_location_id", "default_location_id", "stock_location_ids"], attributes: ["name"], text: (row) => row.name },
  { model: Product, fields: ["product_id", "free_product_id", "parent_product_id"], attributes: ["title", "variant_name"], text: (row) => PRODUCT_VARIANT_LABEL(row) },
  { model: Category, fields: ["category_id", "parent_category_id"], attributes: ["name"], text: (row) => row.name },
  { model: Supplier, fields: ["supplier_id"], attributes: ["name"], text: (row) => row.name },
  { model: Customer, fields: ["customer_id"], attributes: ["name"], text: (row) => row.name },
  { model: Plan, fields: ["plan_id"], attributes: ["name"], text: (row) => row.name },
  { model: Order, fields: ["order_id"], attributes: ["order_number"], text: (row) => `#${row.order_number}` },
  { model: User, fields: ["user_id", "staff_id", "received_by", "cashier_id", "admin_id", "requested_by", "reviewed_by"], attributes: ["name"], text: (row) => row.name },
]
const REF_OF = new Map(REFS.flatMap((ref) => ref.fields.map((field) => [field, ref])))
// "item 2 to_location_id" (a transfer line) → "to_location_id".
const refOf = (field) => REF_OF.get(field.split(" ").pop())

function eachRef(data, visit) {
  if (!data || typeof data !== "object") return
  for (const [field, value] of Object.entries(data)) {
    const ref = refOf(field)
    if (ref) visit(ref, value)
    else if (Array.isArray(value)) value.forEach((row) => eachRef(row, visit))
  }
}

/** UUIDs → names: { location_id: "…uuid" } → { location: "Defense View" }. */
function withNames(data, names) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data
  const out = {}
  for (const [field, value] of Object.entries(data)) {
    const ref = refOf(field)
    if (ref) {
      const nameOf = (id) => names.get(ref).get(id) || id
      const key = field.replace(/_ids$/, "s").replace(/_id$/, "")
      out[key] = Array.isArray(value) ? value.map(nameOf) : value && nameOf(value)
    } else if (Array.isArray(value)) {
      const rows = value.slice(0, MAX_CHILD_ROWS).map((row) => {
        const named = withNames(row, names)
        const keys = named && typeof named === "object" ? Object.keys(named) : []
        return keys.length === 1 ? named[keys[0]] : named
      })
      if (value.length > MAX_CHILD_ROWS) rows.push(`… and ${value.length - MAX_CHILD_ROWS} more`)
      out[field] = rows
    } else out[field] = value
  }
  return out
}

const OUTSIDE = { transaction: null, paranoid: false }

/** The records whose name or store the hook did not see (only a child row was saved, few columns read). */
async function completeValues(records) {
  const missing = new Map()
  for (const record of records) {
    const { spec, values } = record
    const needs = [spec.store || "store_id", spec.name, spec.number].filter((field) => field && spec.model.rawAttributes[field])
    if (values && needs.every((field) => values[field] !== undefined)) continue
    if (!missing.has(spec.model)) missing.set(spec.model, [])
    missing.get(spec.model).push(record)
  }
  for (const [model, list] of missing) {
    const rows = await model.findAll({ where: { id: { [Op.in]: list.map((record) => record.id) } }, ...OUTSIDE })
    const byId = new Map(rows.map((row) => [row.id, row.dataValues]))
    for (const record of list) record.values = { ...byId.get(record.id), ...record.values }
  }
}

async function namesOf(records) {
  const wanted = new Map(REFS.map((ref) => [ref, new Set()]))
  const want = (ref, value) => {
    for (const id of Array.isArray(value) ? value : [value]) if (typeof id === "string") wanted.get(ref).add(id)
  }
  for (const record of records) {
    eachRef(record.before, want)
    eachRef(record.after, want)
    // A stock line is named by its product.
    if (record.values?.product_id) want(REF_OF.get("product_id"), record.values.product_id)
  }
  const names = new Map()
  for (const [ref, ids] of wanted) {
    const rows = ids.size ? await ref.model.findAll({ where: { id: { [Op.in]: [...ids] } }, attributes: ["id", ...ref.attributes], ...OUTSIDE }) : []
    names.set(ref, new Map(rows.map((row) => [row.id, ref.text(row)])))
  }
  return names
}

const ACCOUNTS = { superadmin: "super admin", store_admin: "store admin", customer: "customer account" }

function titleOf(record, names) {
  const { spec } = record
  const values = record.values || {}
  const one = (spec.model === User && ACCOUNTS[values.role]) || spec.one
  const name = spec.label ? spec.label(values) : spec.name && values[spec.name]
  const number = spec.number && values[spec.number] != null ? `#${values[spec.number]}` : ""
  const product = !name && values.product_id ? names.get(REF_OF.get("product_id")).get(values.product_id) : ""
  const text = [name || product, name && number ? `(${number})` : number].filter(Boolean).join(" ")
  return text ? `${one} ${text}` : one
}

/** { product: "Pepsi", qty: 3 } → "product Pepsi, qty 3" */
const inside = (data) =>
  Object.entries(data || {})
    .map(([key, value]) => `${key.replaceAll("_", " ")} ${value && typeof value === "object" ? "…" : value}`)
    .join(", ") || "none"

function say(value) {
  if (value === null || value === undefined || value === "") return "none"
  if (typeof value === "boolean") return value ? "yes" : "no"
  if (Array.isArray(value)) {
    if (!value.length) return "none"
    return value.length <= 3 ? value.map((one) => (typeof one === "object" ? inside(one) : one)).join(" + ") : `${value.length} rows`
  }
  if (typeof value === "object") return inside(value)
  const text = String(value)
  return text.length > 40 ? `${text.slice(0, 40)}…` : text
}

const DONE = { create: "added", delete: "deleted", cancel: "cancelled" }

function noteOf(record, title, before, after) {
  const upper = title.charAt(0).toUpperCase() + title.slice(1)
  if (DONE[record.action]) return `${upper} ${DONE[record.action]}`
  const parts = Object.keys(after).map((field) => {
    const words = field.replaceAll("_", " ").replace(/^is /, "")
    return isSensitiveKey(field) ? `${words} changed` : `${words} ${say(before[field])} → ${say(after[field])}`
  })
  const note = `${upper}: ${parts.join(", ")}`
  return note.length > MAX_NOTE ? `${note.slice(0, MAX_NOTE)}…` : note
}

const plural = (word, count) => (count === 1 ? word : word.endsWith("y") ? `${word.slice(0, -1)}ies` : /(s|x|ch)$/.test(word) ? `${word}es` : `${word}s`)

/** The entries of one request: records → audit_logs rows. */
async function rowsOf(req, records) {
  await completeValues(records)
  const names = await namesOf(records)
  const auth = req.auth || {}
  const ownAccount = !auth.id && /\/auth\//.test(req.originalUrl)
  // Staff tied to one location: what they change belongs to it when the record has none.
  const actorLocation = ["manager", "cashier"].includes(auth.role) ? auth.location_id : null

  const base = {
    device_id: auth.device_id || null,
    channel: auth.channel || "web",
    ip_address: req.ip || null,
    user_agent: req.get("user-agent") || null,
  }
  const rows = records.map((record) => {
    const values = record.values || {}
    const table = tableOf(record.spec.model)
    const userId = record.by?.user_id || auth.id || (ownAccount ? (table === "users" ? record.id : values.user_id) : null) || null
    const title = titleOf(record, names)
    const before = withNames(record.before, names)
    const after = withNames(record.after, names)
    return {
      ...base,
      device_uid: record.by?.device_uid || null,
      title,
      spec: record.spec,
      actor_type: userId ? "user" : "system",
      // A till names the staff member who did it (picked by PIN).
      user_id: (table === "stock_movements" && record.action === "create" && values.staff_id) || userId,
      action: record.action,
      entity_type: table,
      entity_id: record.id,
      store_id: values[record.spec.store || "store_id"] || auth.store_id || null,
      store_id_int: values.store_id_int ?? auth.store_number ?? null,
      location_id: (table === "locations" ? record.id : values.location_id || values.from_location_id) || actorLocation || null,
      location_id_int: values.location_id_int ?? null,
      before_data: before,
      after_data: after,
      note: noteOf(record, title, before, after),
      created_at: record.at,
    }
  })
  return groupMany(rows)
}

/** An import or a bulk edit: more than GROUP_OVER of the same → one entry that lists them. */
export function groupMany(rows) {
  const groups = new Map()
  for (const row of rows) {
    // A till's change stays an entry of its own: it is the record's history.
    const key = [row.store_id, row.entity_type, row.action, row.user_id, row.device_uid ? row.entity_id : ""].join("|")
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return [...groups.values()].flatMap((list) => {
    if (list.length <= GROUP_OVER) return list
    const [first] = list
    const shared = (field) => (list.every((row) => row[field] === first[field]) ? first[field] : null)
    const by = (field) => Object.fromEntries(list.map((row, index) => [`${index + 1}. ${row.title}`, row[field]]))
    const update = first.action === "update"
    const titles = { count: list.length, records: list.map((row) => row.title) }
    return [
      {
        ...first,
        entity_id: null,
        location_id: shared("location_id"),
        location_id_int: shared("location_id_int"),
        before_data: update ? by("before_data") : first.action === "create" ? null : titles,
        after_data: update ? by("after_data") : first.action === "create" ? titles : null,
        note: `${list.length} ${plural(first.spec.one, list.length)} ${DONE[first.action] || "changed"}`,
      },
    ]
  })
}

async function flush(current) {
  const list = current.audit
  if (!list?.length) return
  current.audit = []
  try {
    const records = dropRepeats(mergeChanges(list))
    if (records.length) await writeAudits(await rowsOf(current.req, records))
  } catch (err) {
    logger.error(`Audit of ${current.req.method} ${current.req.originalUrl.split("?")[0]} not saved: ${err.message}`)
  }
}

let registered = false

export function registerAuditHooks() {
  if (registered) return
  registered = true
  SPECS.forEach(hookRecord)
  CHILDREN.forEach(hookChild)
}
