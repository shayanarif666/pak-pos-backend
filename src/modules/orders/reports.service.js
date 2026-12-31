import { SOLD_ORDER_STATUSES } from "../../db/enums.js"
import { Op } from "sequelize"
import { Order } from "./order.model.js"
import { OrderItem } from "./orderItem.model.js"
import { OrderRefund } from "./orderRefund.model.js"
import { Payment } from "../payments/payment.model.js"
import { getStoreForManager } from "../stores/store.service.js"
import { assertPlan } from "../../shared/utils/plan.util.js"
import { money } from "../commerce/pricing.service.js"
import { lineTaxLevels } from "./lineTaxes.js"
import { AppError } from "../../shared/errors/AppError.js"

const PERIODS = new Set(["daily", "weekly", "monthly", "yearly"])
const EXPORT_TYPES = new Set(["sales", "payments", "profit"])
const EXPORT_FORMATS = new Set(["csv", "xlsx", "pdf"])

export function reportScope(actor, query = {}) {
  if (actor.role === "store_admin") {
    const location_id = query.location_id || query.locationId || null
    return {
      role: actor.role,
      location_id,
      cashier_id: query.cashier_id || null,
      all_locations: !location_id,
    }
  }
  if (actor.role === "manager") {
    return {
      role: actor.role,
      location_id: actor.location_id,
      cashier_id: null,
      all_locations: false,
    }
  }
  if (actor.role === "cashier") {
    return {
      role: actor.role,
      location_id: actor.location_id,
      cashier_id: actor.id,
      all_locations: false,
    }
  }
  throw new AppError("Reports are not available for this role", 403)
}

/** web | pos | null (overall / all channels) */
export function normalizeChannel(query = {}) {
  const raw = String(query.channel || "").trim().toLowerCase()
  if (raw === "web" || raw === "pos") return raw
  // overall | all | empty → every channel
  return null
}

const formatters = new Map()
function tzFormatter(zone) {
  if (!formatters.has(zone)) formatters.set(zone, new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }))
  return formatters.get(zone)
}

function tzParts(ms, timeZone) {
  const fmt = tzFormatter(timeZone || "UTC")
  const map = {}
  for (const part of fmt.formatToParts(new Date(ms))) {
    if (part.type !== "literal") map[part.type] = part.value
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
  }
}

/** The store's own day (YYYY-MM-DD) and hour of a moment, wherever the server is. */
export function zonedDay(at = new Date(), timeZone = "Asia/Karachi") {
  const { year, month, day, hour } = tzParts(new Date(at).getTime(), timeZone || "Asia/Karachi")
  return { date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`, hour }
}

/** Inclusive calendar-day bound in a store timezone (default Asia/Karachi). */
export function zonedDayBound(ymd, end = false, timeZone = "Asia/Karachi") {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || "").trim())
  if (!match) return null
  const y = Number(match[1])
  const m = Number(match[2])
  const d = Number(match[3])
  const wantHour = end ? 23 : 0
  const wantMin = end ? 59 : 0
  const wantSec = end ? 59 : 0
  let utc = Date.UTC(y, m - 1, d, wantHour, wantMin, wantSec, end ? 999 : 0)
  for (let i = 0; i < 4; i += 1) {
    const parts = tzParts(utc, timeZone)
    const shown = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
      end ? 999 : 0
    )
    const target = Date.UTC(y, m - 1, d, wantHour, wantMin, wantSec, end ? 999 : 0)
    const diff = target - shown
    utc += diff
    if (Math.abs(diff) < 2) break
  }
  return new Date(utc)
}

export function dateBound(value, end = false, timeZone = "Asia/Karachi") {
  if (!value) return null
  const raw = String(value).trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return zonedDayBound(raw, end, timeZone || "Asia/Karachi")
  }
  const date = new Date(raw)
  return Number.isNaN(date.getTime()) ? null : date
}

export function applyDateRange(where, query = {}, timeZone = "Asia/Karachi") {
  if (!query.from && !query.to) return
  where.placed_at = {}
  const from = dateBound(query.from, false, timeZone)
  const to = dateBound(query.to, true, timeZone)
  if (from) where.placed_at[Op.gte] = from
  if (to) where.placed_at[Op.lte] = to
}

export function orderWhere(actor, query = {}, statuses = SOLD_ORDER_STATUSES, timeZone = "Asia/Karachi") {
  const scope = reportScope(actor, query)
  const where = {
    store_id: actor.store_id,
    order_status: statuses.length === 1 ? statuses[0] : { [Op.in]: statuses },
  }
  if (scope.location_id) where.location_id = scope.location_id
  if (scope.cashier_id) where.cashier_id = scope.cashier_id
  const channel = normalizeChannel(query)
  if (channel) where.channel = channel
  applyDateRange(where, query, timeZone)
  return where
}

export function bucketKey(placedAt, period) {
  // The store's day, written as a UTC date for the week arithmetic below.
  const d = new Date(`${zonedDay(placedAt).date}T00:00:00Z`)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, "0")
  const day = String(d.getUTCDate()).padStart(2, "0")
  if (period === "yearly") return String(y)
  if (period === "monthly") return `${y}-${m}`
  if (period === "weekly") {
    const tmp = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
    const dayNum = tmp.getUTCDay() || 7
    tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum)
    const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1))
    const week = Math.ceil(((tmp - yearStart) / 86400000 + 1) / 7)
    return `${tmp.getUTCFullYear()}-W${String(week).padStart(2, "0")}`
  }
  return `${y}-${m}-${day}`
}

function emptyTotals() {
  return {
    orders: 0,
    revenue: 0,
    tax: 0,
    discount: 0,
    shipping: 0,
    cost: 0,
    refunds: 0,
    total_collected: 0,
    gross_profit: 0,
    tax_collection: emptyTaxCollection(),
  }
}

export function emptyTaxCollection() {
  return {
    product_tax: 0,
    category_tax: 0,
    default_store_tax: 0,
    payment_gst: 0,
    payment_gst_cash: 0,
    payment_gst_card: 0,
    payment_gst_jazzcash: 0,
    payment_gst_easypaisa: 0,
    fbr: 0,
    total: 0,
  }
}

export function remainingQty(item) {
  return Math.max(0, Number(item.quantity) - Number(item.refunded_qty || 0))
}

/** Share of goods+line-tax still active after item refunds (excludes payment GST). */
export function orderRemainingPreGstShare(order) {
  let original = 0
  let remaining = 0
  let anyLeft = false
  for (const item of order.OrderItems || []) {
    const qty = Number(item.quantity || 0)
    if (qty <= 0) continue
    const left = remainingQty(item)
    if (left > 0) anyLeft = true
    const lineBase = Number(item.subtotal || 0) + Number(item.tax_amount || 0)
    original += lineBase
    remaining += lineBase * (left / qty)
  }
  const shipping = Number(order.shipping_fee || 0)
  if (shipping > 0) {
    original += shipping
    if (anyLeft) remaining += shipping
  }
  if (original <= 0) return 0
  return Math.max(0, Math.min(1, remaining / original))
}

export function remainingOrderSubtotal(order) {
  return money(
    (order.OrderItems || []).reduce((sum, item) => {
      const qty = Number(item.quantity || 0)
      if (qty <= 0) return sum
      return sum + Number(item.subtotal || 0) * (remainingQty(item) / qty)
    }, 0)
  )
}

export function orderTaxCollection(order, refund = { amount: 0, tax: 0 }) {
  const collected = emptyTaxCollection()
  for (const item of order.OrderItems || []) {
    const qty = Number(item.quantity || 0)
    const share = qty > 0 ? remainingQty(item) / qty : 0
    if (share <= 0) continue
    const levels = lineTaxLevels(item)
    addMoney(collected, "product_tax", levels.product_tax * share)
    addMoney(collected, "category_tax", levels.category_tax * share)
    addMoney(collected, "default_store_tax", levels.sales_tax * share)
  }

  const orderShare = orderRemainingPreGstShare(order)
  const paymentGstTotal = Number(order.payment_gst_amount || 0) * orderShare
  addMoney(collected, "payment_gst", paymentGstTotal)

  const splits =
    order.tax_breakdown?.payment_gst ||
    order.tax_breakdown?.payment_gst_splits ||
    []
  if (Array.isArray(splits) && splits.length) {
    for (const split of splits) {
      const method = String(split.method || "").toLowerCase()
      const key = `payment_gst_${method}`
      if (Object.prototype.hasOwnProperty.call(collected, key)) {
        addMoney(collected, key, Number(split.gst_amount || 0) * orderShare)
      }
    }
  } else if (paymentGstTotal > 0) {
    const method = String(order.payment_method || "cash").toLowerCase()
    const key = `payment_gst_${method}`
    if (Object.prototype.hasOwnProperty.call(collected, key)) {
      addMoney(collected, key, paymentGstTotal)
    }
  }

  if (order.fbr_invoice_enabled) {
    addMoney(collected, "fbr", Number(order.fbr_tax_amount || 0) * orderShare)
  }

  collected.total = money(
    collected.product_tax +
      collected.category_tax +
      collected.default_store_tax +
      collected.payment_gst
  )
  return collected
}

export function mergeTaxCollection(target, next) {
  addMoney(target, "product_tax", next.product_tax)
  addMoney(target, "category_tax", next.category_tax)
  addMoney(target, "default_store_tax", next.default_store_tax)
  addMoney(target, "payment_gst", next.payment_gst)
  addMoney(target, "payment_gst_cash", next.payment_gst_cash)
  addMoney(target, "payment_gst_card", next.payment_gst_card)
  addMoney(target, "payment_gst_jazzcash", next.payment_gst_jazzcash)
  addMoney(target, "payment_gst_easypaisa", next.payment_gst_easypaisa)
  addMoney(target, "fbr", next.fbr)
  target.total = money(
    target.product_tax + target.category_tax + target.default_store_tax + target.payment_gst
  )
  return target
}

export function addMoney(target, key, value) {
  target[key] = money(Number(target[key] || 0) + Number(value || 0))
}

async function loadCompletedOrders(actor, query, timeZone = "Asia/Karachi") {
  return Order.findAll({
    where: orderWhere(actor, query, SOLD_ORDER_STATUSES, timeZone),
    include: [{ model: OrderItem }],
    order: [["placed_at", "ASC"]],
  })
}

function netCost(order) {
  const items = order.OrderItems || []
  if (!items.length) return Number(order.cost_total || 0)
  return items.reduce((sum, item) => {
    return money(sum + Number(item.cost_price || 0) * remainingQty(item))
  }, 0)
}

async function refundsByOrder(orderIds) {
  const map = new Map()
  if (!orderIds.length) return map
  const rows = await OrderRefund.findAll({
    where: { order_id: { [Op.in]: orderIds } },
  })
  for (const row of rows) {
    const cur = map.get(row.order_id) || { amount: 0, tax: 0 }
    cur.amount = money(cur.amount + Number(row.amount || 0))
    cur.tax = money(cur.tax + Number(row.tax_amount || 0))
    map.set(row.order_id, cur)
  }
  return map
}

export function summarizeOrders(orders, refundMap, period) {
  const groups = new Map()
  const totals = emptyTotals()
  for (const order of orders) {
    const refund = refundMap.get(order.id) || { amount: 0, tax: 0 }
    const remainingSold = (order.OrderItems || []).reduce(
      (sum, item) => sum + remainingQty(item),
      0
    )
    if (remainingSold <= 0 && refund.amount >= Number(order.total_amount)) continue

    const bucket = bucketKey(order.placed_at, period)
    if (!groups.has(bucket)) groups.set(bucket, emptyTotals())
    const row = groups.get(bucket)
    const cost = netCost(order)
    const revenue = money(Math.max(0, Number(order.total_amount) - refund.amount))
    const tax = money(Math.max(0, Number(order.tax_amount) - refund.tax))
    const taxes = orderTaxCollection(order, refund)
    row.orders += 1
    addMoney(row, "revenue", revenue)
    addMoney(row, "tax", tax)
    addMoney(row, "discount", Number(order.discount_amount) + Number(order.coupon_discount_amount))
    addMoney(row, "shipping", order.shipping_fee)
    addMoney(row, "cost", cost)
    addMoney(row, "refunds", refund.amount)
    addMoney(row, "total_collected", revenue)
    mergeTaxCollection(row.tax_collection, taxes)
    // Tax belongs to the government and shipping is a pass-through: neither is profit.
    row.gross_profit = money(row.revenue - row.tax - row.shipping - row.cost)
    totals.orders += 1
    addMoney(totals, "revenue", revenue)
    addMoney(totals, "tax", tax)
    addMoney(totals, "discount", Number(order.discount_amount) + Number(order.coupon_discount_amount))
    addMoney(totals, "shipping", order.shipping_fee)
    addMoney(totals, "cost", cost)
    addMoney(totals, "refunds", refund.amount)
    addMoney(totals, "total_collected", revenue)
    mergeTaxCollection(totals.tax_collection, taxes)
  }
  totals.gross_profit = money(totals.revenue - totals.tax - totals.shipping - totals.cost)
  const rows = [...groups.entries()]
    .sort(([a], [b]) => String(a).localeCompare(String(b)))
    .map(([bucket, stats]) => ({ bucket, ...stats }))
  return { rows, totals }
}

export function resolvePeriod(query) {
  const period = String(query.period || "daily")
  if (!PERIODS.has(period)) throw new AppError("period must be daily, weekly, monthly, or yearly", 400)
  return period
}

export async function dashboardReport(actor, query = {}) {
  const store = await getStoreForManager(actor.store_id)
  const timeZone = store.timezone || "Asia/Karachi"
  const period = resolvePeriod(query)
  const statuses = [...SOLD_ORDER_STATUSES, "voided", "refunded"]
  const orders = await Order.findAll({
    where: orderWhere(actor, query, statuses, timeZone),
    include: [{ model: OrderItem }, { model: Payment }, { model: OrderRefund }],
    order: [["placed_at", "ASC"]],
  })

  const completed = []
  let void_orders = 0
  let refunded_orders = 0
  let refunded_items = 0
  let refunded_amount = 0

  for (const order of orders) {
    if (order.order_status === "voided") {
      void_orders += 1
      continue
    }
    const refunds = order.OrderRefunds || []
    const refundAmount = money(
      refunds.reduce((sum, row) => sum + Number(row.amount || 0), 0)
    )
    const refundTax = money(
      refunds.reduce((sum, row) => sum + Number(row.tax_amount || 0), 0)
    )
    const itemRefundQty = (order.OrderItems || []).reduce(
      (sum, item) => sum + Number(item.refunded_qty || 0),
      0
    )
    refunded_items = money(refunded_items + itemRefundQty)
    refunded_amount = money(refunded_amount + refundAmount)
    if (order.order_status === "refunded") refunded_orders += 1
    completed.push({ order, refund: { amount: refundAmount, tax: refundTax } })
  }

  const refundMap = new Map(
    completed.map(({ order, refund }) => [order.id, refund])
  )
  const liveOrders = completed.map((row) => row.order)
  const { rows, totals } = summarizeOrders(liveOrders, refundMap, period)

  const payMap = new Map(
    ["cash", "card", "jazzcash", "easypaisa"].map((method) => [
      method,
      { method, count: 0, amount: 0, tax: 0 },
    ])
  )
  for (const { order } of completed) {
    for (const payment of order.Payments || []) {
      const method = payment.method
      if (!payMap.has(method)) {
        payMap.set(method, { method, count: 0, amount: 0, tax: 0 })
      }
      const bucket = payMap.get(method)
      bucket.count += 1
      addMoney(bucket, "amount", payment.amount)
      addMoney(bucket, "tax", payment.tax_amount)
    }
  }
  if (refunded_amount > 0 && payMap.has("cash")) {
    const cash = payMap.get("cash")
    cash.amount = money(Math.max(0, Number(cash.amount) - refunded_amount))
  }
  const payments = [...payMap.values()]
  const collected = money(payments.reduce((sum, row) => sum + Number(row.amount), 0))

  return {
    period,
    payments,
    totals: {
      collected,
      cash: payMap.get("cash")?.amount || 0,
      card: payMap.get("card")?.amount || 0,
      jazzcash: payMap.get("jazzcash")?.amount || 0,
      easypaisa: payMap.get("easypaisa")?.amount || 0,
      orders: totals.orders,
      revenue: totals.revenue,
      tax: totals.tax,
      cost: totals.cost,
      discount: totals.discount,
      shipping: totals.shipping,
      gross_profit: totals.gross_profit,
      refunded_items,
      refunded_orders,
      void_orders,
      refunded_amount,
    },
    rows: rows.map((row) => ({
      bucket: row.bucket,
      orders: row.orders,
      revenue: row.revenue,
      tax: row.tax,
      cost: row.cost,
      gross_profit: row.gross_profit,
    })),
  }
}

export async function salesReport(actor, query = {}) {
  const store = await getStoreForManager(actor.store_id)
  const timeZone = store.timezone || "Asia/Karachi"
  const period = resolvePeriod(query)
  const orders = await loadCompletedOrders(actor, query, timeZone)
  const refunds = await refundsByOrder(orders.map((row) => row.id))
  const { rows, totals } = summarizeOrders(orders, refunds, period)
  return {
    period,
    rows: rows.map((row) => ({
      bucket: row.bucket,
      orders: row.orders,
      revenue: row.revenue,
      tax: row.tax,
      discount: row.discount,
      shipping: row.shipping,
    })),
    totals: {
      orders: totals.orders,
      sales_collected: totals.total_collected,
      revenue: totals.revenue,
      cost: totals.cost,
      discounts: totals.discount,
      refunds: totals.refunds,
      tax: totals.tax_collection.total,
      tax_collection: totals.tax_collection,
      shipping: totals.shipping,
      gross_profit: totals.gross_profit,
    },
  }
}

export async function profitReport(actor, query = {}) {
  const store = await getStoreForManager(actor.store_id)
  const timeZone = store.timezone || "Asia/Karachi"
  const period = resolvePeriod(query)
  const orders = await loadCompletedOrders(actor, query, timeZone)
  const refunds = await refundsByOrder(orders.map((row) => row.id))
  const { totals } = summarizeOrders(orders, refunds, period)
  return {
    period,
    totals: {
      orders: totals.orders,
      sales_collected: totals.total_collected,
      cost: totals.cost,
      discounts: totals.discount,
      refunds: totals.refunds,
      tax_collection: totals.tax_collection,
      tax: totals.tax_collection.total,
      gross_profit: totals.gross_profit,
    },
  }
}

export async function paymentsReport(actor, query = {}) {
  const store = await getStoreForManager(actor.store_id)
  const timeZone = store.timezone || "Asia/Karachi"
  const payments = await Payment.findAll({
    include: [
      {
        model: Order,
        required: true,
        attributes: ["id"],
        where: orderWhere(actor, query, SOLD_ORDER_STATUSES, timeZone),
      },
    ],
  })
  const refunds = await refundsByOrder(
    [...new Set(payments.map((row) => row.order_id).filter(Boolean))]
  )
  const groups = new Map()
  let amount = 0
  let tax = 0
  for (const row of payments) {
    const method = row.method
    if (!groups.has(method)) {
      groups.set(method, { method, count: 0, amount: 0, tax: 0 })
    }
    const bucket = groups.get(method)
    bucket.count += 1
    addMoney(bucket, "amount", row.amount)
    addMoney(bucket, "tax", row.tax_amount)
    amount = money(amount + Number(row.amount))
    tax = money(tax + Number(row.tax_amount))
  }
  const refundTotal = [...refunds.values()].reduce((sum, row) => money(sum + row.amount), 0)
  const refundTax = [...refunds.values()].reduce((sum, row) => money(sum + row.tax), 0)
  if (refundTotal > 0) {
    const cash = groups.get("cash") || { method: "cash", count: 0, amount: 0, tax: 0 }
    cash.amount = money(Math.max(0, Number(cash.amount) - refundTotal))
    cash.tax = money(Math.max(0, Number(cash.tax) - refundTax))
    groups.set("cash", cash)
    amount = money(Math.max(0, amount - refundTotal))
    tax = money(Math.max(0, tax - refundTax))
  }
  return {
    rows: [...groups.values()].sort((a, b) => a.method.localeCompare(b.method)),
    totals: { count: payments.length, amount, tax },
  }
}

function csvEscape(value) {
  const text = value == null ? "" : String(value)
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

function toCsv(headers, rows) {
  const lines = [headers.join(",")]
  for (const row of rows) {
    lines.push(headers.map((key) => csvEscape(row[key])).join(","))
  }
  return lines.join("\r\n") + "\r\n"
}

function toXlsx(sheetName, headers, rows) {
  const cells = (values, type = "String") =>
    values
      .map((value) => {
        const isNum = type === "Number" || typeof value === "number"
        const ssType = isNum ? "Number" : "String"
        const text = value == null ? "" : String(value)
        const escaped = text
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
        return `<Cell><Data ss:Type="${ssType}">${escaped}</Data></Cell>`
      })
      .join("")

  const headerRow = `<Row>${cells(headers)}</Row>`
  const body = rows
    .map(
      (row) =>
        `<Row>${headers
          .map((key) => {
            const value = row[key]
            const ssType = typeof value === "number" ? "Number" : "String"
            return cells([value], ssType)
          })
          .join("")}</Row>`
    )
    .join("")

  return (
    `<?xml version="1.0"?>\r\n` +
    `<?mso-application progid="Excel.Sheet"?>\r\n` +
    `<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" ` +
    `xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">` +
    `<Worksheet ss:Name="${sheetName}"><Table>${headerRow}${body}</Table></Worksheet>` +
    `</Workbook>`
  )
}

function toPdf(title, headers, rows) {
  const lines = [title, headers.join(" | "), ...rows.map((row) => headers.map((key) => row[key]).join(" | "))]
  const content = lines
    .map((line, index) => {
      const y = 760 - index * 14
      const safe = String(line).replace(/[()\\]/g, " ")
      return `BT /F1 9 Tf 40 ${y} Td (${safe}) Tj ET`
    })
    .join("\n")
  const stream = content + "\n"
  const objects = [
    "1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj",
    "2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj",
    "3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj",
    `4 0 obj<< /Length ${Buffer.byteLength(stream)} >>stream\n${stream}endstream\nendobj`,
    "5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>endobj",
  ]
  let offset = 9
  const xref = ["0000000000 65535 f "]
  const chunks = ["%PDF-1.1\n"]
  for (const obj of objects) {
    xref.push(String(offset).padStart(10, "0") + " 00000 n ")
    chunks.push(obj + "\n")
    offset += Buffer.byteLength(obj + "\n")
  }
  const xrefStart = offset
  chunks.push(`xref\n0 ${objects.length + 1}\n${xref.join("\n")}\n`)
  chunks.push(`trailer<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`)
  return chunks.join("")
}

function tableFromReport(type, report) {
  if (type === "payments") {
    const headers = ["method", "count", "amount", "tax"]
    return { title: "Payments", headers, rows: report.rows }
  }
  if (type === "profit") {
    const headers = ["orders", "revenue", "cost", "gross_profit"]
    return { title: "Profit", headers, rows: report.totals ? [report.totals] : [] }
  }
  const headers = ["bucket", "orders", "revenue", "tax", "discount", "shipping"]
  return { title: "Sales", headers, rows: report.rows }
}

export async function exportReport(actor, query = {}) {
  const store = await getStoreForManager(actor.store_id)
  await assertPlan(store, "advanced_reports")
  const type = String(query.type || "sales")
  const format = String(query.format || "csv")
  if (!EXPORT_TYPES.has(type)) throw new AppError("type must be sales, payments, or profit", 400)
  if (!EXPORT_FORMATS.has(format)) throw new AppError("format must be csv, xlsx, or pdf", 400)

  const report =
    type === "payments"
      ? await paymentsReport(actor, query)
      : type === "profit"
        ? await profitReport(actor, query)
        : await salesReport(actor, query)
  const table = tableFromReport(type, report)
  if (format === "xlsx") {
    return {
      filename: `${type}-report.xlsx`,
      contentType: "application/vnd.ms-excel",
      body: toXlsx(table.title, table.headers, table.rows),
    }
  }
  if (format === "pdf") {
    return {
      filename: `${type}-report.pdf`,
      contentType: "application/pdf",
      body: toPdf(table.title, table.headers, table.rows),
    }
  }
  return {
    filename: `${type}-report.csv`,
    contentType: "text/csv; charset=utf-8",
    body: toCsv(table.headers, table.rows),
  }
}
