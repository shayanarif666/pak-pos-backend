import { likeText } from "../../shared/utils/like.util.js"
/**
 * POS (channel=pos) GET APIs: the history lists in the same shapes the POST APIs return, with
 * short numbers instead of UUIDs. A store admin sees every location (or one with ?location_id=
 * number or UUID); a manager / cashier only their own location.
 */
import { Op, col, fn } from "sequelize"
import { Order } from "../orders/order.model.js"
import { OrderRefund } from "../orders/orderRefund.model.js"
import { Receipt } from "../payments/receipt.model.js"
import { Payment } from "../payments/payment.model.js"
import { User } from "../auth/user.model.js"
import { Product } from "../catalog/product.model.js"
import { Location } from "../locations/location.model.js"
import { Customer } from "../customers/customer.model.js"
import { ProductStock } from "../catalog/productStock.model.js"
import { StockLot } from "../catalog/stockLot.model.js"
import { Category } from "../catalog/category.model.js"
import { StockMovement } from "../inventory/stockMovement.model.js"
import { StockTransfer } from "../inventory/stockTransfer.model.js"
import { RegisterSession } from "./registerSession.model.js"
import { StaffSession } from "./staffSession.model.js"
import { listCategories } from "../catalog/category.service.js"
import { expiryStatus, listProducts } from "../catalog/product.service.js"
import { Store } from "../stores/store.model.js"
import { categoryOf, figures } from "./saleCatalog.js"
import { effectiveDiscount, ownDiscountOf } from "../catalog/variantDiscount.js"
import { listOffers } from "../offers/offer.service.js"
import { listSuppliers } from "../inventory/supplier.service.js"
import { loadLocation } from "../catalog/productStock.service.js"
import { clockStatusOf } from "./staffSession.service.js"
import {
  currencyFor,
  num,
  numbersOf,
  one,
  posCategories,
  posCustomer,
  posOffers,
  posOrderDetail,
  posOrders,
  posProducts,
  posReceipt,
  posRefundReceipt,
  posRefunds,
  Refs,
  posStockMovements,
  posSupplier,
  posTransfers,
} from "./posResponses.js"
import { AppError } from "../../shared/errors/AppError.js"
import { dateBound } from "../orders/reports.service.js"
import { CASH_MOVEMENT_PARTY, CASH_MOVEMENT_TYPE, CUSTOMER_PAYMENT_METHOD, STOCK_MOVEMENT_REASON, STOCK_MOVEMENT_TYPE, TRANSFER_STATUS } from "../../db/enums.js"
import { CashMovement } from "./cashMovement.model.js"
import { PosDevice } from "./posDevice.model.js"
import { CustomerCreditEntry } from "../customers/customerCreditEntry.model.js"
import { publicPayments } from "../customers/customerPayment.service.js"
import { cashRefs, findCashMovement, publicCashMovement } from "./cashMovement.service.js"
import { StockTransferItem } from "../inventory/stockTransferItem.model.js"
import { NotFoundError } from "../../shared/errors/NotFoundError.js"

const isNumber = (ref) => /^\d+$/.test(String(ref ?? "").trim())
export const queryRef = (query, ...keys) => {
  for (const key of keys) {
    const value = query[key]
    if (value !== undefined && value !== null && String(value).trim() !== "") return String(value).trim()
  }
  return null
}

/** The store and the location the request reads (null = every location, store admin only). */
export async function scopeOf(req) {
  const user = req.user
  const store_id = req.auth?.store_id || user.store_id
  if (user.role !== "store_admin") {
    return { store_id, role: user.role, location_id: req.auth?.location_id || user.location_id }
  }
  const ref = queryRef(req.query, "location_id", "locationId")
  const location_id = ref ? (await loadLocation(store_id, ref)).id : null
  return { store_id, role: user.role, location_id }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Sales and payments are also found by the till's own number: all of it, or its last part (8BFAE7, 8BFAE7-P1).
const TILL_NUMBERED = new Set([Order, Payment])

function rowOfTillNumber(model, storeId, ref) {
  const text = String(ref).trim().replace(/^#/, "")
  // A short number is the server's own number, never the end of a till number.
  if (!text || (isNumber(text) && text.length < 5)) return null
  return model.findOne({
    where: { store_id: storeId, client_local_id: { [Op.or]: [{ [Op.eq]: text }, { [Op.like]: `%-${likeText(text)}` }] } },
    attributes: ["id"],
    order: [["created_at", "DESC"]],
  })
}

/** A row reference (short number or UUID) as the row's UUID, or null when not sent. */
export async function idOf(model, column, storeId, ref, label) {
  if (!ref) return null
  const byTill = TILL_NUMBERED.has(model)
  if (!isNumber(ref) && !(byTill && !UUID_RE.test(ref))) return ref
  const row =
    (isNumber(ref) ? await model.findOne({ where: { store_id: storeId, [column]: Number(ref) }, attributes: ["id"] }) : null) ||
    (byTill ? await rowOfTillNumber(model, storeId, ref) : null)
  if (!row) throw new NotFoundError(`${label} not found`)
  return row.id
}

// ?range= presets (from now back): week | month | 6months | year (also 1w, 1m, 6m, 1y).
const RANGE_PRESETS = {
  week: (d) => d.setDate(d.getDate() - 7),
  "1w": (d) => d.setDate(d.getDate() - 7),
  month: (d) => d.setMonth(d.getMonth() - 1),
  "1m": (d) => d.setMonth(d.getMonth() - 1),
  "6months": (d) => d.setMonth(d.getMonth() - 6),
  "6m": (d) => d.setMonth(d.getMonth() - 6),
  year: (d) => d.setFullYear(d.getFullYear() - 1),
  "1y": (d) => d.setFullYear(d.getFullYear() - 1),
}

function parseDay(value, endOfDay) {
  // A plain date (2026-10-25) covers the whole day in Pakistan: from its start, to its end.
  const date = dateBound(value, endOfDay)
  if (!date) throw new AppError(`${endOfDay ? "to" : "from"} must be a date`, 400)
  return date
}

/**
 * The date window of a list: ?range= preset, and / or ?from= & ?to= (dates or date-times).
 * from / to win over the preset; nothing sent = no date filter.
 */
export function dateWindow(query = {}) {
  const preset = queryRef(query, "range")
  let from = null
  let to = null
  if (preset && preset !== "all") {
    const apply = RANGE_PRESETS[preset]
    if (!apply) throw new AppError("range must be week, month, 6months or year", 400)
    from = new Date()
    apply(from)
  }
  const fromRef = queryRef(query, "from")
  const toRef = queryRef(query, "to")
  if (fromRef) from = parseDay(fromRef, false)
  if (toRef) to = parseDay(toRef, true)
  return { from, to }
}

function dateRange(query, column) {
  const { from, to } = dateWindow(query)
  if (!from && !to) return {}
  const range = {}
  if (from) range[Op.gte] = from
  if (to) range[Op.lte] = to
  return { [column]: range }
}

/** In-memory lists (built by other services): keep rows whose date is inside the window. */
function inWindow(query, dateOf) {
  const { from, to } = dateWindow(query)
  if (!from && !to) return () => true
  return (row) => {
    const at = dateOf(row) ? new Date(dateOf(row)) : null
    return Boolean(at) && (!from || at >= from) && (!to || at <= to)
  }
}

const atLocation = (scope) => (scope.location_id ? { location_id: scope.location_id } : {})

/** A list in a query: "1,2" | [1, 2] | a key repeated (?locations=1&locations=2) | locations[]=1 — as strings, no repeats. */
export function listOf(query, ...keys) {
  const out = []
  for (const key of keys) {
    const value = query[key]
    if (value === undefined || value === null) continue
    for (const part of (Array.isArray(value) ? value : [value]).flatMap((item) => String(item).split(","))) {
      const text = part.trim()
      if (text && !out.includes(text)) out.push(text)
    }
  }
  return out
}

/**
 * The locations of a list: a store admin names any number of them with locations (numbers or UUIDs:
 * ?locations=1,2); without it every location (or the one location_id). A manager / cashier always only their own.
 */
export async function locationWhere(scope, query) {
  if (scope.role !== "store_admin") return atLocation(scope)
  const refs = listOf(query, "locations", "location_ids", "locationIds")
  if (!refs.length) return atLocation(scope)
  const ids = []
  for (const ref of refs) ids.push(await idOf(Location, "location_id_int", scope.store_id, ref, "Location"))
  return { location_id: { [Op.in]: ids } }
}

/** The location UUIDs of ?locations= (store admin only), or null when not sent. */
export async function locationIdsOf(scope, query) {
  if (scope.role !== "store_admin") return null
  const refs = listOf(query, "locations", "location_ids", "locationIds")
  if (!refs.length) return null
  const ids = []
  for (const ref of refs) ids.push(await idOf(Location, "location_id_int", scope.store_id, ref, "Location"))
  return ids
}

/** roles: ?roles=manager,cashier (a list); each must be one of the allowed ones. [] = not sent. */
function rolesOf(query, allowed) {
  const roles = listOf(query, "roles", "role")
  const bad = roles.find((role) => !allowed.includes(role))
  if (bad) throw new AppError(`roles must be ${allowed.join(", ")}`, 400)
  return roles
}

/** isActive: true = active only, false = inactive only, not sent (or null) = every one. */
function activeOf(query) {
  const raw = queryRef(query, "isActive", "is_active")
  if (raw === null || raw === "null") return undefined
  if (["true", "1"].includes(raw.toLowerCase())) return true
  if (["false", "0"].includes(raw.toLowerCase())) return false
  throw new AppError("isActive must be true, false or left out", 400)
}

/**
 * Staff filters of a list whose rows belong to a user (column = the user's column on the row): roles
 * of that user, and q = a text found in the user's name, email or phone, or the row's own number.
 */
async function staffConditions(scope, query, { column, numberColumn, roles }) {
  const conditions = []
  const wanted = rolesOf(query, roles)
  if (wanted.length) {
    const users = await User.findAll({ where: { store_id: scope.store_id, role: { [Op.in]: wanted } }, attributes: ["id"] })
    conditions.push({ [column]: { [Op.in]: users.map((row) => row.id) } })
  }
  const text = queryRef(query, "q")
  if (text) {
    const like = `%${likeText(text)}%`
    const users = await User.findAll({
      where: { store_id: scope.store_id, [Op.or]: [{ name: { [Op.like]: like } }, { email: { [Op.like]: like } }, { phone: { [Op.like]: like } }] },
      attributes: ["id"],
    })
    const any = [{ [column]: { [Op.in]: users.map((row) => row.id) } }]
    if (isNumber(text) && numberColumn) any.push({ [numberColumn]: Number(text) })
    conditions.push({ [Op.or]: any })
  }
  return conditions.length ? { [Op.and]: conditions } : {}
}
export const staffOf = (scope, query) =>
  idOf(User, "user_number", scope.store_id, queryRef(query, "staffId", "staff_id"), "Staff member")

// ---- Pagination: ?page (from 1) & limit (1–200, default 20) on every list ----
const DEFAULT_LIMIT = 20
const MAX_LIMIT = 200

export function pageOf(query) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1)
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number.parseInt(query.limit, 10) || DEFAULT_LIMIT))
  return { page, limit, offset: (page - 1) * limit }
}

// ---- ?ids=5,7,9: only these rows (real-time sync: the till refreshes what an event named) ----
const MAX_IDS = 200

/** The ids of ?ids= (the rows' short numbers), or null when not sent. */
export function idsParam(query) {
  const refs = listOf(query, "ids")
  if (!refs.length) return null
  if (refs.some((ref) => !isNumber(ref))) throw new AppError("ids must be numbers: ids=5,7,9", 400)
  if (refs.length > MAX_IDS) throw new AppError(`ids takes at most ${MAX_IDS} numbers`, 400)
  return refs.map(Number)
}

/** With ids every matching row is on one page (page / limit are not used). */
export function pageFor(query, ids) {
  return ids ? { page: 1, limit: Math.max(1, ids.length), offset: 0 } : pageOf(query)
}

export function paged(rows, total, { page, limit }) {
  return { rows, pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) } }
}

/** A page of a list already in memory (lists built by the catalog / offer / supplier services). */
function slicePage(list, pageInfo) {
  return { items: list.slice(pageInfo.offset, pageInfo.offset + pageInfo.limit), total: list.length }
}

/** Reply of a paged list: data = the page's rows, pagination next to it. */
export function sendPage(res, result, message = "OK") {
  return res.status(200).json({ success: true, message, data: result.rows, pagination: result.pagination, ...(result.totals ? { summary: result.totals } : {}) })
}

// ---- ?with=summary: the totals of every row that matches the filters, not only of the page (the dashboard's cards) ----
export const wantsSummary = (query) => listOf(query, "with").includes("summary")

/** Rows counted (n) and the columns of `sums` added up, one entry per value of the `by` columns. */
async function grouped(model, where, by, sums = []) {
  const rows = await model.findAll({
    where,
    attributes: [...by, [fn("COUNT", col("*")), "n"], ...sums.map((key) => [fn("SUM", col(key)), `sum_${key}`])],
    group: by,
    raw: true,
  })
  return rows.map((row) => ({ ...row, n: Number(row.n), ...Object.fromEntries(sums.map((key) => [key, Number(row[`sum_${key}`] || 0)])) }))
}
const addUp = (rows, key = "n") => Math.round(rows.reduce((sum, row) => sum + Number(row[key] || 0), 0) * 10000) / 10000
const moneyOf = (rows, key) => Math.round(addUp(rows, key) * 100) / 100

// ---- 1. User session history (staff attendance) ----
export async function staffSessions(req) {
  const scope = await scopeOf(req)
  const pageInfo = pageOf(req.query)
  const where = {
    store_id: scope.store_id,
    ...(await locationWhere(scope, req.query)),
    ...dateRange(req.query, "clock_in_at"),
    ...(await staffConditions(scope, req.query, { column: "user_id", numberColumn: "session_number", roles: ["store_admin", "manager", "cashier"] })),
  }
  const staffId = await staffOf(scope, req.query)
  if (staffId) where.user_id = staffId
  // status: clock_in | clock_out; not sent = every session.
  const status = queryRef(req.query, "status")
  if (status) {
    if (!["clock_in", "clock_out"].includes(status)) throw new AppError("status must be clock_in or clock_out", 400)
    where.status = status
  }
  const { rows, count } = await StaffSession.findAndCountAll({
    where,
    order: [["clock_in_at", "DESC"]],
    limit: pageInfo.limit,
    offset: pageInfo.offset,
  })
  const refs = await sessionRefs(rows)
  const result = paged(rows.map((row) => sessionListRow(row, refs)), count, pageInfo)
  if (wantsSummary(req.query)) {
    const [open, staff, locations] = await Promise.all([
      StaffSession.count({ where: { [Op.and]: [where, { status: "clock_in" }] } }),
      StaffSession.count({ where, distinct: true, col: "user_id" }),
      StaffSession.count({ where, distinct: true, col: "location_id" }),
    ])
    result.totals = { total: count, on_shift: open, staff, locations }
  }
  return result
}

/** Users, locations and tills the given staff sessions point at. */
function sessionRefs(rows) {
  return new Refs().loadAll({
    user: rows.map((row) => row.user_id),
    location: rows.map((row) => row.location_id),
    device: rows.flatMap((row) => [row.device_id, row.clock_out_device_id]),
  })
}

/** A row of GET /staff-sessions and GET /staff-sessions/:id. */
function sessionListRow(row, refs) {
  return {
    id: row.session_number,
    staff: refs.staff(row.user_id),
    location: refs.location(row.location_id),
    // The tills (device numbers) they clocked in and out on; null when none was recorded.
    clock_in_device_id: refs.number("device", row.device_id),
    clock_out_device_id: refs.number("device", row.clock_out_device_id),
    status: row.status,
    opening_at: row.clock_in_at,
    closing_at: row.clock_out_at || null,
  }
}

/** GET /staff-sessions/:id — one session (session number or UUID); a manager / cashier: their location only. */
export async function staffSessionOne(req) {
  const scope = await scopeOf(req)
  const ref = String(req.params.id ?? "").trim()
  const row = await StaffSession.findOne({
    where: {
      store_id: scope.store_id,
      ...(await locationWhere(scope, {})),
      ...(isNumber(ref) ? { session_number: Number(ref) } : { id: ref }),
    },
  })
  if (!row) throw new NotFoundError("Staff session not found")
  return sessionListRow(row, await sessionRefs([row]))
}

// ---- Cash movements (Pay In / Pay Out) ----
/**
 * GET /cash-movements: newest first. Filters: type (pay_in | pay_out), partyType, staffId (who entered
 * it), batchId, deviceId, locations (store admin), from / to / range (occurred_at), q (the reason or
 * party name, or the movement number). summary: the Pay In, Pay Out and net of every matching row.
 */
export async function cashMovements(req) {
  const scope = await scopeOf(req)
  const pageInfo = pageOf(req.query)
  const where = {
    store_id: scope.store_id,
    deleted_at: null,
    ...(await locationWhere(scope, req.query)),
    ...dateRange(req.query, "occurred_at"),
  }
  const type = queryRef(req.query, "type")
  if (type) {
    if (!CASH_MOVEMENT_TYPE.includes(type)) throw new AppError("type must be pay_in or pay_out", 400)
    where.type = type
  }
  const partyType = queryRef(req.query, "partyType", "party_type")
  if (partyType) {
    if (!CASH_MOVEMENT_PARTY.includes(partyType)) throw new AppError(`partyType must be one of: ${CASH_MOVEMENT_PARTY.join(", ")}`, 400)
    where.party_type = partyType
  }
  const staffId = await staffOf(scope, req.query)
  if (staffId) where.staff_id = staffId
  const batchRef = queryRef(req.query, "batchId", "batch_id")
  if (batchRef) where.batch_id = await idOf(RegisterSession, "session_number", scope.store_id, batchRef, "Batch")
  const deviceRef = queryRef(req.query, "deviceId", "device_id")
  if (deviceRef) where.device_id = await idOf(PosDevice, "device_number", scope.store_id, deviceRef, "Device")
  const text = queryRef(req.query, "q")
  if (text) {
    const like = `%${likeText(text)}%`
    where[Op.or] = [{ reason: { [Op.like]: like } }, { party_name: { [Op.like]: like } }, ...(isNumber(text) ? [{ movement_number: Number(text) }] : [])]
  }
  const [{ rows, count }, sums] = await Promise.all([
    CashMovement.findAndCountAll({ where, order: [["occurred_at", "DESC"], ["movement_number", "DESC"]], limit: pageInfo.limit, offset: pageInfo.offset }),
    CashMovement.findAll({ where, attributes: ["type", [CashMovement.sequelize.fn("SUM", CashMovement.sequelize.col("amount")), "total"]], group: ["type"], raw: true }),
  ])
  const total = (kind) => Number(sums.find((row) => row.type === kind)?.total || 0)
  const refs = await cashRefs(rows)
  const result = paged(rows.map((row) => publicCashMovement(row, refs)), count, pageInfo)
  result.summary = { pay_in: total("pay_in"), pay_out: total("pay_out"), net: Math.round((total("pay_in") - total("pay_out")) * 100) / 100, count }
  return result
}

/** GET /customers/payments — udhaar paid back, newest first. The summary leaves cancelled ones out. */
export async function customerPayments(req) {
  const scope = await scopeOf(req)
  const pageInfo = pageOf(req.query)
  const where = {
    store_id: scope.store_id,
    kind: "payment",
    ...(await locationWhere(scope, req.query)),
    ...dateRange(req.query, "paid_at"),
  }
  const status = queryRef(req.query, "status")
  if (status) {
    if (!["paid", "cancelled"].includes(status)) throw new AppError("status must be paid or cancelled", 400)
    where.cancelled_at = status === "paid" ? null : { [Op.ne]: null }
  }
  const method = queryRef(req.query, "method")
  if (method) {
    if (!CUSTOMER_PAYMENT_METHOD.includes(method)) throw new AppError(`method must be one of: ${CUSTOMER_PAYMENT_METHOD.join(", ")}`, 400)
    where.method = method
  }
  const staffId = await staffOf(scope, req.query)
  if (staffId) where.created_by = staffId
  const customerRef = queryRef(req.query, "customerId", "customer_id")
  if (customerRef) where.customer_id = await idOf(Customer, "customer_number", scope.store_id, customerRef, "Customer")
  const batchRef = queryRef(req.query, "batchId", "batch_id")
  if (batchRef) where.batch_id = await idOf(RegisterSession, "session_number", scope.store_id, batchRef, "Batch")
  // q: the payment number (2 or #2), or a text in the customer's name / phone or in the note.
  const search = queryRef(req.query, "q")
  if (search) {
    const like = `%${likeText(search)}%`
    const found = await Customer.findAll({
      where: { store_id: scope.store_id, [Op.or]: [{ name: { [Op.like]: like } }, { phone: { [Op.like]: like } }] },
      attributes: ["id"],
      raw: true,
    })
    const number = /^#?([0-9]{1,9})$/.exec(search)?.[1]
    where[Op.or] = [
      { customer_id: { [Op.in]: found.map((row) => row.id) } },
      { note: { [Op.like]: like } },
      ...(number ? [{ payment_number: Number(number) }] : []),
    ]
  }
  const [{ rows, count }, sums] = await Promise.all([
    CustomerCreditEntry.findAndCountAll({ where, order: [["paid_at", "DESC"], ["payment_number", "DESC"]], limit: pageInfo.limit, offset: pageInfo.offset }),
    CustomerCreditEntry.findAll({
      where: { [Op.and]: [where, { cancelled_at: null }] },
      attributes: ["method", [CustomerCreditEntry.sequelize.fn("SUM", CustomerCreditEntry.sequelize.col("amount")), "total"], [CustomerCreditEntry.sequelize.fn("COUNT", "*"), "count"]],
      group: ["method"],
      raw: true,
    }),
  ])
  const result = paged(await publicPayments(rows), count, pageInfo)
  result.summary = {
    total: Math.round(sums.reduce((sum, row) => sum + Number(row.total), 0) * 100) / 100,
    count: sums.reduce((sum, row) => sum + Number(row.count), 0),
    by_method: Object.fromEntries(sums.map((row) => [row.method, Number(row.total)])),
  }
  return result
}

/** GET /cash-movements/:id — one movement (its number or UUID); a manager / cashier: their location only. */
export async function cashMovementOne(req) {
  const row = await findCashMovement(req.user, String(req.params.id ?? "").trim())
  return publicCashMovement(row, await cashRefs([row]))
}

// ---- 2. Categories ----
const byNumber = (a, b) => a.category_number - b.category_number
const CATEGORY_SORTS = {
  name: (a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base", numeric: true }) || byNumber(a, b),
  id_asc: byNumber,
  id_desc: (a, b) => byNumber(b, a),
}

const byProductNumber = (a, b) => a.product_number - b.product_number
const PRODUCT_SORTS = {
  name: (a, b) => a.title.localeCompare(b.title, "en", { sensitivity: "base", numeric: true }) || byProductNumber(a, b),
  id_asc: byProductNumber,
  id_desc: (a, b) => byProductNumber(b, a),
}

/** sort: name (A to Z) | id_asc (1, 2, 3...) | id_desc (newest number first); null = not sent. */
function sortOf(query, sorts) {
  const sort = queryRef(query, "sort")
  if (!sort) return null
  if (!Object.hasOwn(sorts, sort)) throw new AppError(`sort must be one of: ${Object.keys(sorts).join(", ")}`, 400)
  return sorts[sort]
}

export async function categories(req) {
  const scope = await scopeOf(req)
  const ids = idsParam(req.query)
  const pageInfo = pageFor(req.query, ids)
  // locations: a list (store admin only) — the categories sold at any of those locations; isActive: true |
  // false | not sent (every one); q: a text in the name, slug or description.
  const wanted = scope.role === "store_admin" ? listOf(req.query, "locations", "location_ids", "locationIds") : []
  const wantedIds = []
  for (const ref of wanted) wantedIds.push(await idOf(Location, "location_id_int", scope.store_id, ref, "Location"))
  const active = activeOf(req.query)
  const text = (queryRef(req.query, "q") || "").toLowerCase()
  const sort = sortOf(req.query, CATEGORY_SORTS)
  const listed = (await listCategories(scope.store_id, scope, { location_id: scope.location_id }))
    .filter(inWindow(req.query, (row) => row.created_at))
    .filter((row) => active === undefined || Boolean(row.is_active) === active)
    .filter((row) => !wantedIds.length || row.location_scope === "all" || (row.location_ids || []).some((id) => wantedIds.includes(id)))
    .filter((row) => !text || [row.name, row.slug, row.description].some((value) => String(value || "").toLowerCase().includes(text)))
    .filter((row) => !ids || ids.includes(row.category_number))
  // Without sort: sort_order, then the name.
  if (sort) listed.sort(sort)
  const { items, total } = slicePage(listed, pageInfo)
  const active_total = listed.filter((row) => row.is_active).length
  return {
    ...paged(await posCategories(items), total, pageInfo),
    // Of every matching category, not only this page (GET /categories/lists sends it).
    summary: { total, all_locations: listed.filter((row) => row.location_scope === "all").length, active: active_total, inactive: total - active_total },
  }
}

// ---- 3. Products: a lean list (the detail, GET /products/:id, has everything else) ----
// { id (product number), title, sku, barcode, category, image, total_variants, price, stock, status }.
// A product with variants: price and stock are null (each variant has its own, in the detail) and
// total_variants is how many it has; without variants: total_variants is null.
export async function products(req) {
  // Every detail of the product, its variants inside, without any stock (that is GET /products/stock).
  const scope = await scopeOf(req)
  // ids: only these products (product numbers), read straight from the database.
  const numbers = idsParam(req.query)
  const pageInfo = pageFor(req.query, numbers)
  const sort = sortOf(req.query, PRODUCT_SORTS)
  // The categories are filtered below (a list), q is searched by listProducts.
  const query = { ...req.query }
  delete query.categoryId
  delete query.category_id
  // locations: a list (store admin only) — the products sold at any of those locations.
  const wanted = scope.role === "store_admin" ? listOf(req.query, "locations", "location_ids", "locationIds") : []
  let listed
  if (wanted.length) {
    const found = new Map()
    for (const ref of wanted) {
      const locationId = await idOf(Location, "location_id_int", scope.store_id, ref, "Location")
      for (const row of await listProducts(scope, { ...query, location_id: locationId }, { parentsOnly: true, numbers })) found.set(row.id, row)
    }
    listed = [...found.values()].sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
  } else {
    query.location_id = scope.location_id
    listed = await listProducts(scope, query, { parentsOnly: true, numbers })
  }
  listed = listed.filter(inWindow(req.query, (row) => row.created_at))

  // categories: a list of category numbers (or UUIDs); a number that matches no category matches nothing.
  const categoryRefs = listOf(req.query, "categories", "category_ids", "categoryIds", "categoryId", "category_id")
  if (categoryRefs.length) {
    const numbers = categoryRefs.filter(isNumber).map(Number)
    const uuids = categoryRefs.filter((ref) => !isNumber(ref))
    const found = await Category.findAll({
      where: { store_id: scope.store_id, [Op.or]: [...(numbers.length ? [{ category_number: { [Op.in]: numbers } }] : []), ...(uuids.length ? [{ id: { [Op.in]: uuids } }] : [])] },
      attributes: ["id"],
    })
    const ids = new Set(found.map((row) => row.id))
    listed = listed.filter((row) => ids.has(row.category_id))
  }

  // type: pack (sold in packs), loose (a plain item: neither pack nor weight based), weight (sold by weight); a
  // list is allowed. A product with variants matches when any of its variants does.
  const types = listOf(req.query, "type", "types")
  const badType = types.find((type) => !["pack", "loose", "weight"].includes(type))
  if (badType) throw new AppError("type must be pack, loose or weight", 400)
  if (types.length) {
    const isType = (type, row) => (type === "pack" ? Boolean(row.is_pack_product) : type === "weight" ? Boolean(row.is_weight_based) : !row.is_pack_product && !row.is_weight_based)
    listed = listed.filter((view) => (view.has_variants ? view.variants || [] : [view]).some((row) => types.some((type) => isType(type, row))))
  }

  // Without sort: the newest product first.
  if (sort) listed.sort(sort)
  const { items, total } = slicePage(listed, pageInfo)
  const active = listed.filter((row) => row.is_active).length
  return {
    ...paged(await posProducts(items), total, pageInfo),
    // Of every matching product, not only this page (GET /products/lists sends it).
    summary: { total, with_variants: listed.filter((row) => row.has_variants).length, active, inactive: total - active },
  }
}

// ---- 4 / 13. Orders: ?status=completed | pending | cancelled (cancelled + voided) | refunded ----
const ORDER_STATUS = {
  // A sale with some items refunded is still a completed sale (status partial_refunded).
  completed: ["completed", "partial_refunded"],
  partial_refunded: ["partial_refunded"],
  pending: ["pending"],
  cancelled: ["cancelled", "voided"],
  refunded: ["refunded"],
}

export async function orders(req) {
  const scope = await scopeOf(req)
  const ids = idsParam(req.query)
  const pageInfo = pageFor(req.query, ids)
  // locations: a list of location numbers (store admin); else the one location of the scope.
  const where = { store_id: scope.store_id, ...(await locationWhere(scope, req.query)), ...dateRange(req.query, "placed_at") }
  const status = queryRef(req.query, "status")
  if (status && status !== "all") {
    if (!ORDER_STATUS[status]) throw new AppError("status must be completed, partial_refunded, pending, cancelled, refunded or all", 400)
    where.order_status = { [Op.in]: ORDER_STATUS[status] }
  }
  const staffId = await staffOf(scope, req.query)
  if (staffId) where.cashier_id = staffId
  const batchId = await idOf(RegisterSession, "session_number", scope.store_id, queryRef(req.query, "batchId", "batch_id"), "Batch")
  if (batchId) where.register_session_id = batchId
  const custom = queryRef(req.query, "is_custom")
  if (custom != null) where.is_custom = custom === "true" || custom === "1"
  // ?q= the order number: the till's (all of it or a part) or the server's.
  const q = String(queryRef(req.query, "q", "search") ?? "").trim().replace(/^#/, "")
  if (q) where[Op.or] = [{ client_local_id: { [Op.like]: `%${likeText(q)}%` } }, ...(isNumber(q) ? [{ order_number: Number(q) }] : [])]
  if (ids) where.order_number = { [Op.in]: ids }
  const { rows, count } = await Order.findAndCountAll({
    where,
    attributes: ["id"],
    order: [
      ["placed_at", "DESC"],
      ["order_number", "DESC"],
    ],
    limit: pageInfo.limit,
    offset: pageInfo.offset,
  })
  // Every order in full (lines, taxes, discounts, payments, refund figures): this list is the only way to read orders.
  const result = paged(await posOrders(rows.map((row) => row.id)), count, pageInfo)
  if (wantsSummary(req.query)) {
    const all = await grouped(Order, where, ["order_status"], ["total_amount"])
    const sold = all.filter((row) => ["completed", "partial_refunded", "refunded"].includes(row.order_status))
    const orders = addUp(sold)
    const sales = moneyOf(sold, "total_amount")
    result.totals = { total: count, sold: orders, sales, average: orders ? Math.round((sales / orders) * 100) / 100 : 0, refunded: addUp(all.filter((row) => ["refunded", "partial_refunded"].includes(row.order_status))) }
  }
  return result
}

// ---- 5 / 6. Refunds: ?type=complete (whole orders) | partial (some items) ----
// One order's refund rows paid back per method, added up method by method.
export function mergeRefundPayments(parts) {
  const byMethod = new Map()
  for (const row of parts.flatMap((part) => part.payments || [])) {
    const entry = byMethod.get(row.method)
    if (!entry) {
      byMethod.set(row.method, { ...row })
      continue
    }
    if (row.return_amount != null) entry.return_amount = Number(((entry.return_amount || 0) + row.return_amount).toFixed(2))
  }
  return [...byMethod.values()]
}

export async function refunds(req) {
  const scope = await scopeOf(req)
  const pageInfo = pageOf(req.query)
  // One list for every refund: partial and complete together, newest first; type = partial | complete narrows it.
  const type = queryRef(req.query, "type")
  if (type && !["complete", "partial", "all"].includes(type)) throw new AppError("type must be complete, partial or all", 400)
  const where = { store_id: scope.store_id, ...(await locationWhere(scope, req.query)), ...dateRange(req.query, "created_at") }
  if (type === "complete") where.refund_type = "complete"
  else if (type === "partial") where.refund_type = { [Op.or]: ["partial", null] }
  const orderId = await idOf(Order, "order_number", scope.store_id, queryRef(req.query, "orderId", "order_id"), "Order")
  if (orderId) where.order_id = orderId
  // The batch the money left from, and who gave it back.
  const batchId = await idOf(RegisterSession, "session_number", scope.store_id, queryRef(req.query, "batchId", "batch_id"), "Batch")
  if (batchId) where.register_session_id = batchId
  const staffId = await idOf(User, "user_number", scope.store_id, queryRef(req.query, "staffId", "staff_id"), "Staff")
  if (staffId) where.cashier_id = staffId

  // A partial refund is one entry. A complete refund writes one row per order line: one entry per order, its lines added up.
  const found = await OrderRefund.findAll({ where, attributes: ["id", "order_id", "refund_type"], order: [["refund_number", "DESC"]] })
  const groups = []
  const completeOf = new Map()
  for (const row of found) {
    if (row.refund_type !== "complete") {
      groups.push([row.id])
    } else if (completeOf.has(row.order_id)) {
      completeOf.get(row.order_id).push(row.id)
    } else {
      const group = [row.id]
      completeOf.set(row.order_id, group)
      groups.push(group)
    }
  }
  const { items, total } = slicePage(groups, pageInfo)
  // Every refund row of this page in one go, then added up per order (items joined).
  const order = items.flatMap((ids) => [...ids].reverse())
  const shaped = await posRefunds(order) // same order as the ids
  const byUuid = new Map(order.map((id, index) => [id, shaped[index]]))
  const rows = items.map((ids) => {
    const parts = [...ids].reverse().map((id) => byUuid.get(id)).filter(Boolean)
    const entry = { ...parts[0], refund_items: parts.flatMap((part) => part.refund_items) }
    for (const part of parts.slice(1)) {
      for (const key of ["order_discount_amount", "total_payment_surcharge_refunded", "total_refunded_amount"]) entry[key] = Number(((entry[key] || 0) + (part[key] || 0)).toFixed(2))
    }
    entry.payments = mergeRefundPayments(parts)
    return entry
  })
  const result = paged(rows, total, pageInfo)
  if (wantsSummary(req.query)) {
    const partial = found.filter((row) => row.refund_type !== "complete").length
    result.totals = { total, partial, complete: total - partial, amount: moneyOf(await grouped(OrderRefund, where, ["refund_type"], ["amount"]), "amount") }
  }
  return result
}

// ---- 7. Stock movements ----
export async function stockMovements(req) {
  const scope = await scopeOf(req)
  const pageInfo = pageOf(req.query)
  const where = { store_id: scope.store_id, ...(await locationWhere(scope, req.query)), ...dateRange(req.query, "created_at") }
  const productId = await idOf(Product, "product_number", scope.store_id, queryRef(req.query, "productId", "product_id"), "Product")
  if (productId) where.product_id = productId
  // type (movement_type also works) and reason: each may be a list (type=stock_in,stock_out).
  const types = listOf(req.query, "type", "types", "movement_type")
  const badType = types.find((value) => !STOCK_MOVEMENT_TYPE.includes(value))
  if (badType) throw new AppError(`type must be ${STOCK_MOVEMENT_TYPE.join(", ")}`, 400)
  if (types.length) where.movement_type = { [Op.in]: types }
  const reasons = listOf(req.query, "reason", "reasons")
  const badReason = reasons.find((value) => !STOCK_MOVEMENT_REASON.includes(value))
  if (badReason) throw new AppError(`reason must be ${STOCK_MOVEMENT_REASON.join(", ")}`, 400)
  if (reasons.length) where.reason = { [Op.in]: reasons }
  // q: a text in the product's title, SKU or barcode (or its variant's name, SKU, barcode), in the note, or the movement number.
  const text = queryRef(req.query, "q")
  if (text) {
    const like = `%${likeText(text)}%`
    const found = await Product.findAll({
      where: { store_id: scope.store_id, [Op.or]: [{ title: { [Op.like]: like } }, { sku: { [Op.like]: like } }, { barcode: { [Op.like]: like } }, { variant_name: { [Op.like]: like } }] },
      attributes: ["id"],
    })
    // The variants of a product found by its own title / barcode.
    const children = found.length ? await Product.findAll({ where: { parent_product_id: { [Op.in]: found.map((row) => row.id) } }, attributes: ["id"] }) : []
    const ids = [...new Set([...found, ...children].map((row) => row.id))]
    where[Op.and] = [{ [Op.or]: [...(ids.length ? [{ product_id: { [Op.in]: ids } }] : []), { reason_note: { [Op.like]: like } }, ...(isNumber(text) ? [{ movement_number: Number(text) }] : [])] }]
  }
  const { rows, count } = await StockMovement.findAndCountAll({
    where,
    order: [
      ["created_at", "DESC"],
      ["movement_number", "DESC"],
    ],
    limit: pageInfo.limit,
    offset: pageInfo.offset,
  })
  const result = paged(await withProductImages(await posStockMovements(rows), rows), count, pageInfo)
  if (wantsSummary(req.query)) {
    const [into, out, types] = await Promise.all([
      StockMovement.sum("qty", { where: { [Op.and]: [where, { qty: { [Op.gt]: 0 } }] } }),
      StockMovement.sum("qty", { where: { [Op.and]: [where, { qty: { [Op.lt]: 0 } }] } }),
      grouped(StockMovement, where, ["movement_type"]),
    ])
    result.totals = { total: count, stock_in: Number(into || 0), stock_out: Math.abs(Number(out || 0)), adjustments: addUp(types.filter((row) => row.movement_type === "adjustment")) }
  }
  return result
}

/** A product row's image: its featured image, else the first of its images; null = none. */
function productImageOf(row) {
  if (!row) return null
  if (row.featured_image) return row.featured_image
  let list = row.images
  if (typeof list === "string") {
    try {
      list = JSON.parse(list)
    } catch {
      list = []
    }
  }
  const first = Array.isArray(list) ? list[0] : null
  return (typeof first === "string" ? first : first?.url) || null
}

/**
 * GET /stock-movements: product.image (the product's) and variant.image (the variant's own; null = use the
 * product's) on each movement. views[i] is the reply of movements[i].
 */
async function withProductImages(views, movements) {
  const ids = [...new Set(movements.map((row) => row.product_id).filter(Boolean))]
  if (!ids.length) return views
  const own = await Product.findAll({ where: { id: { [Op.in]: ids } }, attributes: ["id", "parent_product_id", "featured_image", "images"], paranoid: false })
  const parentIds = [...new Set(own.map((row) => row.parent_product_id).filter(Boolean))]
  const parents = parentIds.length ? await Product.findAll({ where: { id: { [Op.in]: parentIds } }, attributes: ["id", "featured_image", "images"], paranoid: false }) : []
  const byId = new Map([...own, ...parents].map((row) => [row.id, row]))
  return views.map((view, index) => {
    const row = byId.get(movements[index]?.product_id)
    if (!row || !view) return view
    const parent = row.parent_product_id ? byId.get(row.parent_product_id) : null
    return {
      ...view,
      product: view.product ? { ...view.product, image: productImageOf(parent || row) } : view.product,
      variant: view.variant ? { ...view.variant, image: productImageOf(row) } : view.variant,
    }
  })
}

// ---- 8. Stock transfers (sent from or arriving at the location) ----
export async function stockTransfers(req) {
  const scope = await scopeOf(req)
  const pageInfo = pageOf(req.query)
  const where = { store_id: scope.store_id, ...dateRange(req.query, "created_at") }
  const conditions = []
  // locations: a list (store admin only) of the locations a transfer is sent from or has a line going to; a
  // manager / cashier only their own.
  const locationIds = (await locationIdsOf(scope, req.query)) ?? (scope.location_id ? [scope.location_id] : null)
  if (locationIds) {
    const incoming = await StockTransferItem.findAll({
      where: { store_id: scope.store_id, to_location_id: { [Op.in]: locationIds } },
      attributes: ["transfer_id"],
    })
    conditions.push({ [Op.or]: [{ from_location_id: { [Op.in]: locationIds } }, { id: { [Op.in]: [...new Set(incoming.map((row) => row.transfer_id))] } }] })
  }
  // status: pending | on_the_way | completed | cancelled (a list is allowed); left out = every transfer.
  const statuses = listOf(req.query, "status", "statuses")
  const badStatus = statuses.find((value) => !TRANSFER_STATUS.includes(value))
  if (badStatus) throw new AppError(`status must be ${TRANSFER_STATUS.join(", ")}`, 400)
  if (statuses.length) where.status = { [Op.in]: statuses }
  // q: a text in a product's title, SKU or barcode (or its variant's), in a location's name, in the note, or the transfer number.
  const text = queryRef(req.query, "q")
  if (text) {
    const like = `%${likeText(text)}%`
    const products = await Product.findAll({
      where: { store_id: scope.store_id, [Op.or]: [{ title: { [Op.like]: like } }, { sku: { [Op.like]: like } }, { barcode: { [Op.like]: like } }, { variant_name: { [Op.like]: like } }] },
      attributes: ["id"],
    })
    const children = products.length ? await Product.findAll({ where: { parent_product_id: { [Op.in]: products.map((row) => row.id) } }, attributes: ["id"] }) : []
    const productIds = [...new Set([...products, ...children].map((row) => row.id))]
    const places = (await Location.findAll({ where: { store_id: scope.store_id, name: { [Op.like]: like } }, attributes: ["id"] })).map((row) => row.id)
    const lines = productIds.length || places.length
      ? await StockTransferItem.findAll({
          where: { store_id: scope.store_id, [Op.or]: [...(productIds.length ? [{ product_id: { [Op.in]: productIds } }] : []), ...(places.length ? [{ to_location_id: { [Op.in]: places } }] : [])] },
          attributes: ["transfer_id"],
        })
      : []
    conditions.push({
      [Op.or]: [
        { note: { [Op.like]: like } },
        ...(isNumber(text) ? [{ transfer_number: Number(text) }] : []),
        ...(places.length ? [{ from_location_id: { [Op.in]: places } }] : []),
        ...(lines.length ? [{ id: { [Op.in]: [...new Set(lines.map((row) => row.transfer_id))] } }] : []),
      ],
    })
  }
  if (conditions.length) where[Op.and] = conditions
  const { rows, count } = await StockTransfer.findAndCountAll({
    where,
    include: [{ model: StockTransferItem, as: "items" }],
    distinct: true,
    order: [["created_at", "DESC"]],
    limit: pageInfo.limit,
    offset: pageInfo.offset,
  })
  const result = paged(await posTransfers(rows), count, pageInfo)
  if (wantsSummary(req.query)) {
    const all = await grouped(StockTransfer, where, ["status"])
    result.totals = { total: count, ...Object.fromEntries(TRANSFER_STATUS.map((name) => [name, addUp(all.filter((row) => row.status === name))])) }
  }
  return result
}

// ---- 9. Offers ----
export async function offers(req) {
  const scope = await scopeOf(req)
  const pageInfo = pageOf(req.query)
  const all = await listOffers({ ...scope, id: req.user.id }, { ...req.query, location_id: scope.location_id })
  const { items, total } = slicePage(all.filter(inWindow(req.query, (row) => row.created_at)), pageInfo)
  return paged(await posOffers(items), total, pageInfo)
}

// ---- 10. Suppliers ----
export async function suppliers(req) {
  const scope = await scopeOf(req)
  const ids = idsParam(req.query)
  const pageInfo = pageFor(req.query, ids)
  // locations: a list (store admin only) — the suppliers that serve any of those locations; isActive: true | false |
  // not sent (every one); q: a text in the name, email, phone, address or payment terms.
  const wanted = scope.role === "store_admin" ? listOf(req.query, "locations", "location_ids", "locationIds") : []
  const wantedIds = []
  for (const ref of wanted) wantedIds.push(await idOf(Location, "location_id_int", scope.store_id, ref, "Location"))
  const active = activeOf(req.query)
  const text = (queryRef(req.query, "q") || "").toLowerCase()
  const all = (await listSuppliers(scope.store_id, scope, { ...req.query, location_id: scope.location_id }))
    .filter(inWindow(req.query, (row) => row.created_at))
    .filter((row) => active === undefined || Boolean(row.is_active) === active)
    .filter((row) => !wantedIds.length || row.location_scope === "all" || (row.location_ids || []).some((id) => wantedIds.includes(id)))
    .filter((row) => !text || [row.name, row.email, row.phone, row.address, row.payment_terms].some((value) => String(value || "").toLowerCase().includes(text)))
    .filter((row) => !ids || ids.includes(row.supplier_number))
  const { items, total } = slicePage(all, pageInfo)
  return paged(items.map(posSupplier), total, pageInfo)
}

// ---- 11. Customers (udhaar) ----
// A customer with no location belongs to every location; one with a location shows there only.
export async function customers(req) {
  const scope = await scopeOf(req)
  const ids = idsParam(req.query)
  const pageInfo = pageFor(req.query, ids)
  // Dates: from / to only (the created date).
  const where = { store_id: scope.store_id, ...dateRange({ from: req.query.from, to: req.query.to }, "created_at") }
  if (scope.location_id) where[Op.and] = [{ [Op.or]: [{ location_id: scope.location_id }, { location_id: null }] }]
  const search = queryRef(req.query, "q")
  if (search) {
    const like = `%${likeText(search)}%`
    where[Op.or] = [{ name: { [Op.like]: like } }, { phone: { [Op.like]: like } }, { email: { [Op.like]: like } }]
  }
  if (ids) where.customer_number = { [Op.in]: ids }
  where.deleted_at = null
  const { rows, count } = await Customer.findAndCountAll({
    where,
    include: [{ model: Location, attributes: ["id", "name", "location_id_int"] }],
    order: [["customer_number", "ASC"]],
    limit: pageInfo.limit,
    offset: pageInfo.offset,
  })
  const result = paged(
    rows.map((row) => posCustomer({ ...row.toJSON(), location_number: row.Location?.location_id_int })),
    count,
    pageInfo
  )
  if (wantsSummary(req.query)) {
    const [owing, owed, given] = await Promise.all([
      Customer.count({ where: { [Op.and]: [where, { remaining_debt: { [Op.gt]: 0 } }] } }),
      Customer.sum("remaining_debt", { where }),
      Customer.sum("total_debt", { where }),
    ])
    result.totals = { total: count, owing, remaining_debt: Number(owed || 0), total_debt: Number(given || 0) }
  }
  return result
}

// ---- 12. Batch history (cash drawer opening / closing) ----
export async function batches(req) {
  const scope = await scopeOf(req)
  const ids = idsParam(req.query)
  const pageInfo = pageFor(req.query, ids)
  const where = {
    store_id: scope.store_id,
    ...(await locationWhere(scope, req.query)),
    ...dateRange(req.query, "opened_at"),
    ...(await staffConditions(scope, req.query, { column: "cashier_id", numberColumn: "session_number", roles: ["store_admin", "manager", "cashier"] })),
  }
  const staffId = await staffOf(scope, req.query)
  if (staffId) where.cashier_id = staffId
  // status: open | closed; not sent = every batch.
  const status = queryRef(req.query, "status")
  if (status) {
    if (!["open", "closed"].includes(status)) throw new AppError("status must be open or closed", 400)
    where.status = status
  }
  if (ids) where.session_number = { [Op.in]: ids }
  const { rows, count } = await RegisterSession.findAndCountAll({
    where,
    // The number settles batches opened at the same moment, so no page repeats or misses one.
    order: [["opened_at", "DESC"], ["session_number", "DESC"]],
    limit: pageInfo.limit,
    offset: pageInfo.offset,
  })
  const refs = await batchRefs(rows)
  const result = paged(rows.map((row) => batchListRow(row, refs)), count, pageInfo)
  if (wantsSummary(req.query)) {
    const all = await grouped(RegisterSession, where, ["status"], ["cash_sales", "cash_variance"])
    result.totals = { total: count, open: addUp(all.filter((row) => row.status === "open")), cash_sales: moneyOf(all, "cash_sales"), cash_variance: moneyOf(all, "cash_variance") }
  }
  return result
}

/** A batch in the history list: the drawer only — what it opened with, the cash sales, what was counted at closing. */
function batchListRow(row, refs) {
  return {
    id: row.session_number,
    staff: refs.staff(row.cashier_id),
    location: refs.location(row.location_id),
    status: row.status,
    // The tills (device numbers) it was opened and closed on; null when none was recorded.
    opening_device_id: refs.number("device", row.device_id),
    closing_device_id: refs.number("device", row.close_device_id),
    opening_device_uid: refs.get("device", row.device_id)?.device_uid || null,
    closing_device_uid: refs.get("device", row.close_device_id)?.device_uid || null,
    // Who closed it; staff is who opened it. null = open, or not known.
    closed_by: refs.staff(row.closed_by),
    opening_amount: num(row.opening_cash),
    cash_sales: num(row.cash_sales),
    total_cash: num(row.counted_cash),
    cash_variance: num(row.cash_variance),
    opening_at: row.opened_at,
    closing_at: row.closed_at || null,
  }
}

const batchRefs = (rows) =>
  new Refs().loadAll({
    user: rows.flatMap((row) => [row.cashier_id, row.closed_by]),
    location: rows.map((row) => row.location_id),
    device: rows.flatMap((row) => [row.device_id, row.close_device_id]),
  })

function batchRow(row, refs) {
  return {
    id: row.session_number,
    staff: refs.staff(row.cashier_id),
    location: refs.location(row.location_id),
    status: row.status,
    opening_device_id: refs.number("device", row.device_id),
    closing_device_id: refs.number("device", row.close_device_id),
    opening_device_uid: refs.get("device", row.device_id)?.device_uid || null,
    closing_device_uid: refs.get("device", row.close_device_id)?.device_uid || null,
    // Who closed it; staff is who opened it. null = open, or not known.
    closed_by: refs.staff(row.closed_by),
    opening_amount: num(row.opening_cash),
    opening_at: row.opened_at,
    cash_sales: num(row.cash_sales),
    card_sales: num(row.card_sales),
    jazzcash_sales: num(row.jazzcash_sales),
    easypaisa_sales: num(row.easypaisa_sales),
    total_sales: num(row.total_sales),
    expected_cash: num(row.expected_cash),
    total_cash: num(row.counted_cash),
    cash_variance: num(row.cash_variance),
    closing_at: row.closed_at || null,
  }
}

/** The open batch of a staff member (?staffId, default the signed-in user) at the location. */
export async function currentBatch(req) {
  const scope = await scopeOf(req)
  const location_id = scope.location_id || req.auth?.location_id || req.user.location_id
  const staffId = (await staffOf(scope, req.query)) || req.user.id
  const row = await RegisterSession.findOne({
    where: { store_id: scope.store_id, location_id, cashier_id: staffId, status: "open" },
    order: [["opened_at", "DESC"]],
  })
  if (!row) return null
  return batchRow(row, await batchRefs([row]))
}

// ---- 14. Staff (managers and cashiers, with whether they are clocked in) ----
export async function staff(req) {
  const scope = await scopeOf(req)
  const ids = idsParam(req.query)
  const pageInfo = pageFor(req.query, ids)
  const where = { store_id: scope.store_id, role: { [Op.in]: ["manager", "cashier"] }, deleted_at: null, ...(await locationWhere(scope, req.query)), ...dateRange(req.query, "created_at") }
  // roles: manager and / or cashier (a list); isActive: true | false, not sent = every staff member.
  const roles = rolesOf(req.query, ["manager", "cashier"])
  if (roles.length) where.role = { [Op.in]: roles }
  const active = activeOf(req.query)
  if (active !== undefined) where.is_active = active
  // q: a text in the name, email or phone, or the staff number.
  const text = queryRef(req.query, "q")
  if (text) {
    const like = `%${likeText(text)}%`
    where[Op.or] = [{ name: { [Op.like]: like } }, { email: { [Op.like]: like } }, { phone: { [Op.like]: like } }, ...(isNumber(text) ? [{ user_number: Number(text) }] : [])]
  }
  if (ids) where.user_number = { [Op.in]: ids }
  const { rows, count } = await User.findAndCountAll({
    where,
    order: [["user_number", "ASC"]],
    limit: pageInfo.limit,
    offset: pageInfo.offset,
  })
  // Each staff member of THIS page with their own sessions history: the latest sessions_limit (default 10,
  // at most 50), newest first, and sessions_total = all their sessions. Only the page's staff are loaded.
  const sessionsLimit = Math.min(50, Math.max(1, Number(queryRef(req.query, "sessions_limit", "sessionsLimit")) || 10))
  const [clock, history] = await Promise.all([
    clockStatusOf(scope.store_id, rows.map((row) => row.id)),
    Promise.all(
      rows.map((row) =>
        StaffSession.findAndCountAll({
          where: { store_id: scope.store_id, user_id: row.id },
          order: [["clock_in_at", "DESC"]],
          limit: sessionsLimit,
        })
      )
    ),
  ])
  const sessionsOfPage = history.flatMap((list) => list.rows)
  const refs = await new Refs().loadAll({
    location: [...rows.map((row) => row.location_id), ...sessionsOfPage.map((session) => session.location_id)],
    device: sessionsOfPage.flatMap((session) => [session.device_id, session.clock_out_device_id]),
  })
  const result = paged(
    rows.map((row, index) => ({
      id: row.user_number,
      location: refs.location(row.location_id),
      name: row.name,
      email: row.email,
      pin: row.pin || null,
      role: row.role,
      phone: row.phone || null,
      status: clock.get(row.id) || "clock_out",
      is_active: Boolean(row.is_active),
      sessions_total: history[index].count,
      sessions: history[index].rows.map((session) => staffSessionRow(session, refs)),
    })),
    count,
    pageInfo
  )
  if (wantsSummary(req.query)) {
    const all = await User.findAll({ where, attributes: ["id", "role"], raw: true })
    const shifts = await clockStatusOf(scope.store_id, all.map((row) => row.id))
    const has = (role) => all.filter((row) => row.role === role).length
    result.totals = { total: count, on_shift: [...shifts.values()].filter((status) => status === "clock_in").length, managers: has("manager"), cashiers: has("cashier") }
  }
  return result
}

/** One session of a staff member's history (GET /staff and GET /staff/:id). */
function staffSessionRow(session, refs) {
  const end = session.clock_out_at ? new Date(session.clock_out_at) : new Date()
  return {
    id: session.session_number,
    location: refs.location(session.location_id),
    clock_in_device_id: refs.number("device", session.device_id),
    clock_out_device_id: refs.number("device", session.clock_out_device_id),
    status: session.status,
    opening_at: session.clock_in_at,
    closing_at: session.clock_out_at || null,
    hours_worked: Math.round(((end - new Date(session.clock_in_at)) / 3600000) * 100) / 100,
  }
}

/**
 * GET /staff/:id — one staff member (:id = staff number or UUID) as GET /staff lists them, with their
 * sessions history paged: page / limit are for the sessions (newest first); pagination goes next to data.
 * from / to narrow the sessions to their clock-in dates. A manager / cashier only sees their location's staff.
 */
export async function staffOne(req) {
  const scope = await scopeOf(req)
  const ref = String(req.params.id ?? "").trim()
  const where = {
    store_id: scope.store_id,
    role: { [Op.in]: ["manager", "cashier"] },
    deleted_at: null,
    ...(await locationWhere(scope, {})),
    ...(isNumber(ref) ? { user_number: Number(ref) } : { id: ref }),
  }
  const row = await User.findOne({ where })
  if (!row) throw new NotFoundError("Staff not found")
  const pageInfo = pageOf(req.query)
  const [clock, history] = await Promise.all([
    clockStatusOf(scope.store_id, [row.id]),
    StaffSession.findAndCountAll({
      where: { store_id: scope.store_id, user_id: row.id, ...dateRange(req.query, "clock_in_at") },
      order: [["clock_in_at", "DESC"]],
      limit: pageInfo.limit,
      offset: pageInfo.offset,
    }),
  ])
  const refs = await new Refs().loadAll({
    location: [row.location_id, ...history.rows.map((session) => session.location_id)],
    device: history.rows.flatMap((session) => [session.device_id, session.clock_out_device_id]),
  })
  const page = paged(history.rows.map((session) => staffSessionRow(session, refs)), history.count, pageInfo)
  return {
    data: {
      id: row.user_number,
      location: refs.location(row.location_id),
      name: row.name,
      email: row.email,
      pin: row.pin || null,
      role: row.role,
      phone: row.phone || null,
      status: clock.get(row.id) || "clock_out",
      is_active: Boolean(row.is_active),
      sessions_total: history.count,
      sessions: page.rows,
    },
    pagination: page.pagination,
  }
}

// ---- 16. Transactions (one per order payment) ----
export async function transactions(req) {
  const scope = await scopeOf(req)
  const pageInfo = pageOf(req.query)
  const where = { store_id: scope.store_id, ...(await locationWhere(scope, req.query)), ...dateRange(req.query, "created_at") }
  const orderId = await idOf(Order, "order_number", scope.store_id, queryRef(req.query, "orderId", "order_id"), "Order")
  if (orderId) where.order_id = orderId
  for (const key of ["method", "status"]) {
    const value = queryRef(req.query, key)
    if (value) where[key] = value
  }
  const { rows, count } = await Payment.findAndCountAll({
    where,
    order: [
      ["created_at", "DESC"],
      ["transaction_number", "DESC"],
    ],
    limit: pageInfo.limit,
    offset: pageInfo.offset,
  })
  const result = paged(await transactionRows(rows), count, pageInfo)
  if (wantsSummary(req.query)) {
    const all = await grouped(Payment, where, ["method", "status"], ["amount"])
    const paid = all.filter((row) => row.status === "success")
    const cash = paid.filter((row) => row.method === "cash")
    const collected = moneyOf(paid, "amount")
    result.totals = { total: count, collected, cash: moneyOf(cash, "amount"), other: Math.round((collected - moneyOf(cash, "amount")) * 100) / 100 }
  }
  return result
}

/**
 * Transactions (payment rows) as the API returns them: { id (transaction number), reference (the till's card /
 * wallet reference), order { id, status }, location, method, amount, tax_amount (the part of amount that is
 * the goods' tax; null = not known, older sales), surcharge_amount (the old payment surcharge),
 * currency, status, paid_at }.
 */
export async function transactionRows(rows) {
  const refs = await new Refs().loadAll({ order: rows.map((row) => row.order_id), location: rows.map((row) => row.location_id) })
  // The store's one currency, as on its orders and refunds.
  const currency = await currencyFor(rows.map((row) => row.store_id))
  return rows.map((row) => ({
    id: row.transaction_number,
    client_local_id: row.client_local_id || null,
    reference: row.gateway_transaction_id || null,
    order: refs.order(row.order_id),
    location: refs.location(row.location_id),
    method: row.method,
    amount: num(row.amount),
    tax_amount: row.line_tax_amount == null ? null : num(row.line_tax_amount),
    surcharge_amount: num(row.tax_amount) ?? 0,
    currency: currency(row.store_id),
    status: row.status,
    paid_at: row.paid_at,
  }))
}

/** GET /transactions/:id — one transaction by its number (or UUID). */
export async function transactionDetail(req, ref) {
  const scope = await scopeOf(req)
  const id = await idOf(Payment, "transaction_number", scope.store_id, ref, "Transaction")
  const row = await Payment.findOne({ where: { id, store_id: scope.store_id } })
  if (!row) throw new NotFoundError("Transaction not found")
  assertAtScope(scope, row, "Transaction")
  return (await transactionRows([row]))[0]
}

// ---- Products: expiry manager (stock rows with an expiry date, soonest first) ----
export async function expiryList(req) {
  const scope = await scopeOf(req)
  const pageInfo = pageOf(req.query)
  const store = await Store.findByPk(scope.store_id, { attributes: ["expiry_warning_days", "expiry_critical_days"] })
  // A deleted variant's lots are left out (they stay in the database).
  const deletedIds = (await Product.findAll({ where: { store_id: scope.store_id, deleted_at: { [Op.ne]: null } }, attributes: ["id"] })).map((row) => row.id)
  // One row per lot with an expiry date (stock that came in together), soonest first.
  const { rows, count } = await StockLot.findAndCountAll({
    where: { store_id: scope.store_id, expiry_date: { [Op.ne]: null }, deleted_at: null, qty: { [Op.gt]: 0 }, ...atLocation(scope), ...dateRange(req.query, "expiry_date"), ...(deletedIds.length ? { product_id: { [Op.notIn]: deletedIds } } : {}) },
    order: [["expiry_date", "ASC"], ["lot_number", "ASC"]],
    limit: pageInfo.limit,
    offset: pageInfo.offset,
  })
  const products = new Map(
    (
      await Product.findAll({
        where: { id: { [Op.in]: [...new Set(rows.map((row) => row.product_id))] } },
        attributes: ["id", "product_number", "title", "sku", "barcode", "unit", "variant_number", "variant_name"],
        include: [{ model: Product, as: "parent", attributes: ["id", "product_number", "title"] }],
      })
    ).map((row) => [row.id, row])
  )
  const locations = new Map(
    (await Location.findAll({ where: { id: { [Op.in]: [...new Set(rows.map((row) => row.location_id))] } }, attributes: ["id", "location_id_int", "name"] })).map((row) => [row.id, row])
  )
  return paged(
    rows.map((row) => {
      const product = products.get(row.product_id)
      const location = locations.get(row.location_id)
      return {
        // A variant: its product's number and title, and variant { id (number in the product), name }.
        product: product
          ? {
              id: product.parent ? product.parent.product_number : product.product_number,
              title: product.parent ? product.parent.title : product.title,
              sku: product.sku,
              barcode: product.barcode,
              unit: product.unit,
              ...(product.parent ? { variant: { id: product.variant_number, name: product.variant_name } } : {}),
            }
          : null,
        location: location ? { id: location.location_id_int, name: location.name } : { id: row.location_id_int, name: null },
        lot: { id: row.lot_number, received_at: row.received_at },
        qty: num(row.qty),
        expiry_date: row.expiry_date,
        expiry_status: expiryStatus(row.expiry_date, store?.expiry_warning_days, store?.expiry_critical_days),
      }
    }),
    count,
    pageInfo
  )
}

// ---- Products: weight manager (products sold by weight) ----
export async function weightList(req) {
  const scope = await scopeOf(req)
  const pageInfo = pageOf(req.query)
  // The Weight Based Products tab as a short list: one row per product (or variant) sold by weight. A
  // product with variants is not a row itself, its weight variants are. Prices are per ONE unit (kg /
  // gram); stock is at the location read; price_with_tax is what one unit is charged: the price after
  // the product and category discounts, plus every tax (the product's, the Taxes page's, the category's).
  const products = (await listProducts(scope, { location_id: scope.location_id }, { parentsOnly: true })).filter(inWindow(req.query, (row) => row.created_at))
  const refs = await new Refs().loadAll({ category: products.map((view) => view.category_id) })
  const flat = []
  for (const view of products) {
    const category = categoryOf(view, refs)
    const categoryRef = refs.category(view.category_id)
    if (view.has_variants) {
      for (const row of view.variants || []) {
        if (row.is_weight_based) flat.push({ product: view, row, variant: true, category, categoryRef })
      }
    } else if (view.is_weight_based) {
      flat.push({ product: view, row: view, variant: false, category, categoryRef })
    }
  }
  flat.sort((a, b) => a.product.title.localeCompare(b.product.title) || (a.row.variant_number ?? 0) - (b.row.variant_number ?? 0))
  // q: a text in the name (with the variant: "Almonds - Raw"), SKU, barcode or category.
  const text = (queryRef(req.query, "q") || "").toLowerCase()
  const found = text
    ? flat.filter(({ product, row, variant, categoryRef }) =>
        [variant ? `${product.title} - ${row.name}` : product.title, product.sku, product.barcode, row.sku, row.barcode, categoryRef?.name].some((value) => String(value || "").toLowerCase().includes(text)))
    : flat
  const { items, total } = slicePage(found, pageInfo)
  const rows = items.map(({ product, row, variant, category, categoryRef }) => {
    const stock = Number(Number(row.total_qty || 0).toFixed(3))
    const pack = Boolean(row.is_pack_product) && Number(row.pack_size) >= 1
    const unit = figures(row, {
      discountRule: (() => {
        const found = variant ? effectiveDiscount(row, product) : ownDiscountOf(product)
        return found ? { has_product_discount: true, discount_type: found.type, discount_value: found.value, discount_applies_to: found.applies_to || "all", is_weight_based: true } : {}
      })(),
      category,
      isWeightBased: true,
    })
    const price = row.selling_price == null ? null : Number(row.selling_price)
    return {
      id: product.product_number,
      title: product.title,
      variant: variant ? { id: row.variant_number, name: row.name } : null,
      sku: row.sku,
      category: categoryRef,
      image: (variant ? row.image : null) || product.featured_image || null,
      unit: product.unit,
      price,
      // The cost is for the store admin / manager, not the till.
      cost_price: scope.role === "cashier" || row.cost_price == null ? null : Number(row.cost_price),
      price_with_tax:
        price == null || unit.unit_tax_value == null ? null : Number((price - unit.unit_discount_value + unit.unit_tax_value).toFixed(2)),
      pack: pack ? { size: Number(row.pack_size), price: Number(row.pack_selling_price) } : null,
      stock,
      qty_packs: pack ? (row.stocks || []).reduce((sum, one) => sum + Number(one.number_of_packs || 0), 0) : null,
      status: row.is_active === false || (!variant && product.is_active === false) ? "inactive" : "active",
    }
  })
  return paged(rows, total, pageInfo)
}

// ---- Orders: one order by its number (or UUID) ----
export async function orderDetail(req, ref) {
  const scope = await scopeOf(req)
  const orderId = await idOf(Order, "order_number", scope.store_id, ref, "Order")
  const order = await Order.findOne({ where: { id: orderId, store_id: scope.store_id }, attributes: ["id", "location_id"] })
  if (!order) throw new NotFoundError("Order not found")
  assertAtScope(scope, order, "Order")
  const [view] = await posOrders([order.id])
  const payments = await Payment.findAll({ where: { order_id: order.id }, order: [["transaction_number", "ASC"]] })
  const refunds = await OrderRefund.findAll({ where: { order_id: order.id }, attributes: ["id"], order: [["refund_number", "ASC"]] })
  return {
    ...view,
    // Every payment of the sale (one transaction each).
    transactions: await transactionRows(payments),
    // Every refund of the order with its lines (what each order line got back is also on order_items).
    refunds: await posRefunds(refunds.map((row) => row.id)),
  }
}

function assertAtScope(scope, row, label) {
  if (scope.role !== "store_admin" && row.location_id && row.location_id !== scope.location_id) {
    throw new NotFoundError(`${label} not found`)
  }
}

// ---- 17. Receipt by order id (the sale receipt) ----
export async function orderReceipt(req, ref) {
  const scope = await scopeOf(req)
  const orderId = await idOf(Order, "order_number", scope.store_id, ref, "Order")
  const order = await Order.findOne({ where: { id: orderId, store_id: scope.store_id } })
  if (!order) throw new NotFoundError("Order not found")
  assertAtScope(scope, order, "Order")
  // Refunds also write receipts for the order; the sale receipt is the one no refund points at.
  const refundReceipts = (
    await OrderRefund.findAll({ where: { order_id: order.id }, attributes: ["receipt_id"] })
  ).map((row) => row.receipt_id)
  const receipt = await Receipt.findOne({
    where: { order_id: order.id, ...(refundReceipts.length ? { id: { [Op.notIn]: refundReceipts } } : {}) },
    order: [["issued_at", "ASC"]],
  })
  if (!receipt) throw new NotFoundError("Receipt not found")
  // posReceipt carries the store currency.
  return posReceipt(receipt)
}

// ---- 18. Receipt by refund id ----
export async function refundReceipt(req, ref) {
  const scope = await scopeOf(req)
  const refundId = await idOf(OrderRefund, "refund_number", scope.store_id, ref, "Refund")
  const refund = await OrderRefund.findOne({ where: { id: refundId, store_id: scope.store_id } })
  if (!refund) throw new NotFoundError("Refund not found")
  assertAtScope(scope, refund, "Refund")
  const receipt = refund.receipt_id ? await Receipt.findByPk(refund.receipt_id) : null
  if (!receipt) throw new NotFoundError("Refund receipt not found")
  return posRefundReceipt(refund, receipt)
}

// ---- 11. Detailed reporting: the report rows' UUIDs as the POS's short numbers ----
const isUuid = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value))

async function renumber(rows, model, column, idOfRow = (row) => row.id) {
  const ids = rows.map(idOfRow).filter(isUuid)
  const numbers = await numbersOf(model, column, ids)
  for (const row of rows) {
    const id = idOfRow(row)
    if (isUuid(id)) row.id = numbers.get(id) ?? null
  }
}

/** Product rows (id = a product UUID): id = the product number; a variant also gets variant_id. */
async function productIds(rows) {
  const ids = rows.map((row) => row.id).filter(isUuid)
  if (!ids.length) return
  const found = await Product.findAll({
    where: { id: { [Op.in]: [...new Set(ids)] } },
    attributes: ["id", "product_number", "variant_number"],
    include: [{ model: Product, as: "parent", attributes: ["id", "product_number"] }],
  })
  const byId = new Map(found.map((row) => [row.id, row]))
  for (const row of rows) {
    if (!isUuid(row.id)) continue
    const product = byId.get(row.id)
    row.id = product ? (product.parent ? product.parent.product_number : product.product_number) : null
    if (product?.parent) row.variant_id = product.variant_number
  }
}

/** POS reply of GET /reports/breakdown: same report, ids as short numbers. */
export async function shortReportIds(report) {
  const rows = (key) => report?.[key]?.rows || []
  await productIds(rows("by_product"))
  await renumber(rows("by_cashier"), User, "user_number")
  await renumber(rows("stock_movement"), StockMovement, "movement_number")
  await renumber(rows("z_reports"), RegisterSession, "session_number")
  for (const row of rows("z_reports")) row.session_id = row.id
  // Inventory rows are stock rows (one per product and location): show the product number.
  const stockRows = rows("inventory").filter((row) => isUuid(row.id))
  if (stockRows.length) {
    const stocks = await ProductStock.findAll({
      where: { id: { [Op.in]: stockRows.map((row) => row.id) } },
      attributes: ["id", "product_id"],
    })
    const productOf = new Map(stocks.map((row) => [row.id, row.product_id]))
    for (const row of stockRows) row.id = productOf.get(row.id) ?? null
    await productIds(stockRows)
  }
  // Refund / void rows: "refund" ids are refunds, "voided:<order>" / "cancelled:<order>" orders.
  const refundRows = rows("refund_void")
  await renumber(refundRows.filter((row) => row.type === "refund"), OrderRefund, "refund_number")
  const orderRows = refundRows.filter((row) => row.type !== "refund")
  for (const row of orderRows) row.id = String(row.id).split(":").pop()
  await renumber(orderRows, Order, "order_number")
  return report
}

// ---- 15. Tax-rate: the rates without their internal UUIDs ----
export function posTaxRates(data) {
  return {
    ...data,
    sales_tax_rate: num(data.sales_tax_rate),
    rates: (data.rates || []).map((rate) => ({ payment_method: rate.payment_method, gst_percent: num(rate.gst_percent) })),
  }
}

// ---- Store profile / locations: the view with its short number as id and no UUID fields ----
const UUID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function withoutUuids(value) {
  if (Array.isArray(value)) return value.map(withoutUuids)
  if (!value || typeof value !== "object" || value instanceof Date) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => !(typeof v === "string" && UUID_VALUE.test(v)))
      .map(([k, v]) => [k, withoutUuids(v)])
  )
}

/** POS shape of a view whose short number is in numberKey (store_number, location_number...). */
export function posView(view, numberKey) {
  const json = view?.toJSON ? view.toJSON() : view
  if (!json) return json
  const { [numberKey]: number, ...rest } = withoutUuids(json)
  return { id: number ?? null, ...rest }
}
