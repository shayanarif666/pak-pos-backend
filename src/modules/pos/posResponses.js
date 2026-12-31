/**
 * POS (channel=pos) response shapes. The POS works with short numbers (order_number,
 * user_number, location number...), so each builder turns the stored UUIDs into those numbers
 * and uses the field names of the POS contract (staffId, locationId, batchId...).
 *
 * Next to each id the reply carries a small summary of what it points at — staff { id, name,
 * role }, location { id, name }, product { id, title, sku, unit }... — so a screen never has to
 * look ids up one by one. The lookups are batched: a list loads every referenced row of a table
 * with one IN (...) query (see Refs), never one query per row.
 */
import { thresholdUnit } from "../catalog/stockThreshold.js"
import { movementLot } from "../inventory/movementLot.js"
import { categoryOf, figures } from "./saleCatalog.js"
import { bulksForProducts } from "../discounts/bulkDiscount.service.js"
import { effectiveDiscount } from "../catalog/variantDiscount.js"
import { Op } from "sequelize"
import { PosDevice } from "./posDevice.model.js"
import { Order } from "../orders/order.model.js"
import { OrderItem } from "../orders/orderItem.model.js"
import { OrderRefund } from "../orders/orderRefund.model.js"
import { OrderRefundItem } from "../orders/orderRefundItem.model.js"
import { Receipt } from "../payments/receipt.model.js"
import { Payment } from "../payments/payment.model.js"
import { Store } from "../stores/store.model.js"
import { Location } from "../locations/location.model.js"
import { User } from "../auth/user.model.js"
import { Customer } from "../customers/customer.model.js"
import { Product } from "../catalog/product.model.js"
import { Category } from "../catalog/category.model.js"
import { Supplier } from "../inventory/supplier.model.js"
import { RegisterSession } from "./registerSession.model.js"
import { publicTransfer } from "../inventory/transfer.service.js"
import { buildReceiptView, buildRefundReceiptView, remainingAmountOf } from "./receiptView.js"

export const num = (value) => (value == null ? null : Number(value))

/** Map(uuid -> short number) for one model's rows. */
export async function numbersOf(model, column, ids) {
  const list = [...new Set(ids.filter(Boolean))]
  if (!list.length) return new Map()
  const rows = await model.findAll({ where: { id: { [Op.in]: list } }, attributes: ["id", column] })
  return new Map(rows.map((row) => [row.id, row[column]]))
}

export const one = async (model, column, id) => (id ? (await numbersOf(model, column, [id])).get(id) ?? null : null)

export async function currencyOf(storeId) {
  const store = await Store.findByPk(storeId, { attributes: ["currency"] })
  return store?.currency || "PKR"
}

// ---- Batched lookups ----

const KINDS = {
  user: { model: User, attributes: ["id", "user_number", "name", "role"] },
  location: { model: Location, attributes: ["id", "location_id_int", "name"] },
  product: {
    model: Product,
    attributes: ["id", "product_number", "title", "sku", "barcode", "unit", "category_id", "parent_product_id", "variant_number", "variant_name", "pack_size", "pack_selling_price"],
  },
  category: { model: Category, attributes: ["id", "category_number", "name", "tax_name"] },
  supplier: { model: Supplier, attributes: ["id", "supplier_number", "name", "phone"] },
  customer: { model: Customer, attributes: ["id", "customer_number", "name", "phone", "remaining_debt", "advance"] },
  batch: { model: RegisterSession, attributes: ["id", "session_number", "status"] },
  order: { model: Order, attributes: ["id", "order_number", "order_status", "client_local_id"] },
  receipt: { model: Receipt, attributes: ["id", "receipt_number"] },
  device: { model: PosDevice, attributes: ["id", "device_number", "name", "device_uid"] },
}

/** Rows of other tables a reply points at, loaded per table with one IN (...) query. */
export class Refs {
  constructor() {
    this.rows = Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, new Map()]))
  }

  /** Loads the given ids of a kind (already loaded ones are skipped). */
  async load(kind, ids) {
    const { model, attributes } = KINDS[kind]
    const missing = [...new Set(ids.filter(Boolean))].filter((id) => !this.rows[kind].has(id))
    if (!missing.length) return this
    const rows = await model.findAll({ where: { id: { [Op.in]: missing } }, attributes })
    for (const row of rows) this.rows[kind].set(row.id, row)
    // A variant's product too (its reply shows the product and the variant).
    if (kind === "product") await this.load("product", rows.map((row) => row.parent_product_id))
    return this
  }

  /** Loads several kinds at once: { user: [ids], location: [ids], ... }. */
  async loadAll(spec) {
    await Promise.all(Object.entries(spec).map(([kind, ids]) => this.load(kind, ids)))
    return this
  }

  get(kind, id) {
    return id ? this.rows[kind].get(id) || null : null
  }

  // Short number of a row (null when not set / not found).
  number(kind, id) {
    const row = this.get(kind, id)
    if (!row) return null
    const key = { user: "user_number", location: "location_id_int", product: "product_number", category: "category_number", supplier: "supplier_number", customer: "customer_number", batch: "session_number", order: "order_number", receipt: "receipt_number", device: "device_number" }[kind]
    return row[key] ?? null
  }

  // Embedded summaries.
  staff(id) {
    const row = this.get("user", id)
    return row ? { id: row.user_number, name: row.name, role: row.role } : null
  }
  location(id) {
    const row = this.get("location", id)
    return row ? { id: row.location_id_int, name: row.name } : null
  }
  /**
   * A product { id, title, sku, unit }. A variant: its product's number and title, its own sku,
   * and variant { id (number inside the product), name } — as the POS sends product_id + variant_id.
   */
  product(id) {
    const row = this.get("product", id)
    if (!row) return null
    const parent = row.parent_product_id ? this.get("product", row.parent_product_id) : null
    if (!parent) return { id: row.product_number, title: row.title, sku: row.sku, unit: row.unit }
    return {
      id: parent.product_number,
      title: parent.title,
      sku: row.sku,
      unit: row.unit,
      variant: { id: row.variant_number, name: row.variant_name },
    }
  }
  /** { product, variant }: a variant shows its product (load parents first) and its own number. */
  productAndVariant(id) {
    const row = this.get("product", id)
    if (!row) return { product: null, variant: null }
    if (!row.parent_product_id) return { product: this.product(id), variant: null }
    return {
      product: this.product(row.parent_product_id),
      variant: { id: row.variant_number, name: row.variant_name, sku: row.sku },
    }
  }
  category(id) {
    const row = this.get("category", id)
    return row ? { id: row.category_number, name: row.name } : null
  }
  supplier(id) {
    const row = this.get("supplier", id)
    return row ? { id: row.supplier_number, name: row.name, phone: row.phone || null } : null
  }
  customer(id) {
    const row = this.get("customer", id)
    return row ? { id: row.customer_number, name: row.name, phone: row.phone || null } : null
  }
  batch(id) {
    const row = this.get("batch", id)
    return row ? { id: row.session_number, status: row.status } : null
  }
  order(id) {
    const row = this.get("order", id)
    return row ? { id: row.order_number, client_local_id: row.client_local_id || null, status: row.order_status } : null
  }
}

/** Currency code by store id, for the stores of a list (one query). */
export async function currencyFor(storeIds) {
  const ids = [...new Set(storeIds.filter(Boolean))]
  const stores = ids.length ? await Store.findAll({ where: { id: { [Op.in]: ids } }, attributes: ["id", "currency"] }) : []
  const byId = new Map(stores.map((store) => [store.id, store.currency || "PKR"]))
  return (storeId) => byId.get(storeId) || "PKR"
}

const byIds = (rows, ids) => {
  const map = new Map(rows.map((row) => [row.id, row]))
  return ids.map((id) => map.get(id)).filter(Boolean)
}

// ---- Orders ----

/** Orders by UUID, in the given order, with their items and every summary. */
export async function posOrders(orderIds) {
  const ids = [...new Set(orderIds.filter(Boolean))]
  if (!ids.length) return []
  const orders = byIds(
    await Order.findAll({
      where: { id: { [Op.in]: ids } },
      include: [{ model: OrderItem }, { model: Payment, attributes: ["amount", "status"] }],
    }),
    ids
  )
  const credit = await creditRefundedByOrder(ids)
  const refunded = await refundFiguresByOrder(ids)
  const items = orders.flatMap((order) => order.OrderItems || [])
  const refs = await new Refs().loadAll({
    user: orders.flatMap((order) => [order.cashier_id, order.cancelled_by]),
    customer: orders.map((order) => order.customer_id),
    batch: orders.map((order) => order.register_session_id),
    location: orders.map((order) => order.location_id),
    product: items.map((item) => item.product_id),
  })
  // The line's category as sold; older lines (saved before it was kept) fall back to the product's.
  await refs.load(
    "category",
    items.map((item) => item.category_id || refs.get("product", item.product_id)?.category_id)
  )
  const currency = await currencyFor(orders.map((order) => order.store_id))
  const receipts = await saleReceiptNumbers(orders.map((order) => order.id))
  return orders.map((order) =>
    orderView(order, refs, currency(order.store_id), remainingAmountOf(order, order.Payments, credit.get(order.id) || 0), receipts, refunded.get(order.id))
  )
}

const money2 = (value) => Number(Number(value || 0).toFixed(2))

/**
 * What was given back on each order, from its refund rows (partial and complete): per order
 * { count, amount (goods after discount), tax, discount_amount, total (money returned), items }
 * and, in items, the same per order line (order_item_id) with the qty refunded.
 */
async function refundFiguresByOrder(orderIds) {
  const refunds = await OrderRefund.findAll({
    where: { order_id: { [Op.in]: orderIds } },
    attributes: ["id", "order_id", "amount", "refund_type"],
    include: [{ model: OrderRefundItem, attributes: ["order_item_id", "quantity", "subtotal", "tax_amount", "discount_amount"] }],
  })
  const out = new Map()
  for (const refund of refunds) {
    const entry = out.get(refund.order_id) || { count: 0, complete: false, amount: 0, tax: 0, discount_amount: 0, total: 0, items: new Map() }
    // A complete refund is one refund (it writes a row per order line).
    if (refund.refund_type !== "complete") entry.count += 1
    else if (!entry.complete) {
      entry.complete = true
      entry.count += 1
    }
    entry.total += Number(refund.amount) || 0
    for (const line of refund.OrderRefundItems || []) {
      const amount = Number(line.subtotal) || 0
      const tax = Number(line.tax_amount) || 0
      const discount = Number(line.discount_amount) || 0
      entry.amount += amount
      entry.tax += tax
      entry.discount_amount += discount
      const row = entry.items.get(line.order_item_id) || { qty: 0, amount: 0, tax: 0, discount_amount: 0 }
      row.qty += Number(line.quantity) || 0
      row.amount += amount
      row.tax += tax
      row.discount_amount += discount
      entry.items.set(line.order_item_id, row)
    }
    out.set(refund.order_id, entry)
  }
  return out
}

/** The refund figures of one order line: is_refunded, refund_qty (in the line's unit), amount, tax, discount, total. */
function lineRefundView(item, entry) {
  const row = entry?.items.get(item.id)
  const units = row?.qty || 0
  const pack = item.sale_unit === "pack" && Number(item.pack_size) > 0
  return {
    is_refunded: units > 0 || Number(item.refunded_qty) > 0,
    refund_qty: pack ? Number((units / Number(item.pack_size)).toFixed(4)) : Number(units.toFixed(4)),
    refund_amount: money2(row?.amount),
    refund_tax: money2(row?.tax),
    refund_discount_amount: money2(row?.discount_amount),
    refund_total: money2((row?.amount || 0) + (row?.tax || 0)),
  }
}

export async function posOrder(orderId) {
  return (await posOrders([orderId]))[0] || null
}

function parseList(value) {
  if (Array.isArray(value)) return value
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return []
}

/** unit | pack; a pack line: packs sold, pack size and the price of one pack (qty is in units). */
function saleUnitView(item) {
  if (item.sale_unit !== "pack") return { sale_unit: "unit" }
  return { sale_unit: "pack", packs: num(item.qty_packs), pack_size: item.pack_size ?? null, pack_price: num(item.pack_price) }
}

/** A line's taxes as sold: [{ id (a Taxes page tax), level, name, type, value, amount, by_method (split payment only) }]. */
function lineTaxesOf(item) {
  const sent = parseList(item.line_taxes)
  if (sent.length) {
    return sent.map((tax) => ({ id: tax.id ?? null, level: tax.level, name: tax.name ?? null, type: tax.type || "percentage", value: num(tax.rate ?? tax.value), amount: num(tax.amount), ...(tax.by_method?.length ? { by_method: tax.by_method.map(({ method, value, taxable, amount }) => ({ method, value, taxable, amount })) } : {}) }))
  }
  // Lines saved before the till sent each tax: rebuilt from the product / category / sales tax kept.
  const out = parseList(item.product_taxes).map((tax) => ({ id: null, level: "product", name: tax.name ?? null, type: tax.type || "percentage", value: num(tax.value), amount: num(tax.amount) }))
  if (Number(item.category_tax_amount) > 0) {
    out.push({ id: null, level: "category", name: item.category_tax_name || null, type: item.category_tax_type || "percentage", value: num(item.category_tax_value), amount: num(item.category_tax_amount) })
  }
  if (Number(item.sales_tax_amount) > 0) out.push({ id: null, level: "sales", name: "Sales Tax", type: "percentage", value: null, amount: num(item.sales_tax_amount) })
  return out
}

/** A line's discounts as sold: [{ id (the discount's number: store / bulk / bundle only), level, name, type, value }]. */
function lineDiscountsOf(item) {
  const sent = parseList(item.discount_entries)
  if (sent.length) return sent.map((row) => ({ id: row.id ?? null, level: row.level, name: row.name ?? null, type: row.type || "percentage", value: num(row.value) }))
  // Lines saved before the till sent each discount: the product / category discount and the offers kept.
  const out = []
  if (item.product_discount && typeof item.product_discount === "object") out.push({ id: null, level: "product", name: item.product_discount.name ?? null, type: item.product_discount.type || "percentage", value: num(item.product_discount.value) })
  if (item.category_discount && typeof item.category_discount === "object") out.push({ id: null, level: "category", name: item.category_discount.name ?? null, type: item.category_discount.type || "percentage", value: num(item.category_discount.value) })
  for (const offer of parseList(item.offers).filter((row) => row?.id != null)) {
    out.push({ id: null, level: "store", name: offer.name || null, type: offer.discount_type || "percentage", value: num(offer.discount_value) })
  }
  return out
}

function orderItemView(item, refs, refundEntry) {
  const subtotal = num(item.subtotal) ?? 0
  const taxAmount = num(item.tax_amount) ?? 0
  const packLine = item.sale_unit === "pack"
  // What the line cost before its discount: price × qty as sold (per pack on a pack line).
  const gross = packLine ? Number(item.pack_price || 0) * Number(item.qty_packs || 0) : Number(item.unit_price || 0) * Number(item.quantity || 0)
  const figures = {
    gross_amount: item.gross_amount != null ? Number(item.gross_amount) : Number(gross.toFixed(2)),
    discount: lineDiscountsOf(item),
    discount_amount: num(item.discount_amount) ?? 0,
    subtotal,
    taxes: lineTaxesOf(item),
    tax_amount: taxAmount,
    // The till's total as saved; older lines: subtotal + tax.
    total: item.total != null ? Number(item.total) : Number((subtotal + taxAmount).toFixed(2)),
    // The bundle the line was sold in (its number) and its role: buy | reward.
    ...(item.bundle_id != null ? { bundle_id: item.bundle_id, bundle_role: item.bundle_role || null } : {}),
    ...lineRefundView(item, refundEntry),
  }
  if (item.product_id) {
    const categoryId = item.category_id || refs.get("product", item.product_id)?.category_id
    const category = refs.category(categoryId)
    return {
      id: item.item_number,
      // The product as sold: the title saved on the line (it may have been renamed since).
      product: { ...(refs.product(item.product_id) || { id: null, sku: null, unit: null }), title: item.title },
      category: category ? { ...category, name: item.category_name || category.name } : null,
      qty: packLine ? num(item.qty_packs) : num(item.quantity),
      sale_unit: packLine ? "pack" : "unit",
      ...(packLine ? { pack_size: item.pack_size ?? null, units: num(item.quantity) } : {}),
      // One pack's price on a pack line, one unit's otherwise.
      unit_price: packLine ? num(item.pack_price) : num(item.unit_price),
      ...figures,
    }
  }
  return {
    id: item.item_number,
    is_custom: true,
    name: item.title,
    category: item.custom_category ? { id: null, name: item.custom_category } : null,
    qty: num(item.quantity),
    unit_price: num(item.unit_price),
    ...figures,
  }
}

function paymentSplitsOf(order) {
  let breakdown = order.tax_breakdown
  if (typeof breakdown === "string") {
    try {
      breakdown = JSON.parse(breakdown)
    } catch {
      breakdown = null
    }
  }
  return Array.isArray(breakdown?.payment_gst) ? breakdown.payment_gst : []
}

/** The order discount as sold: { id, name, type, value } or null. */
function orderDiscountOf(order, amount) {
  let sent = order.order_discount
  if (typeof sent === "string") {
    try {
      sent = JSON.parse(sent)
    } catch {
      sent = null
    }
  }
  if (sent && typeof sent === "object") return { id: sent.id ?? null, name: sent.name ?? null, type: sent.type || "percentage", value: num(sent.value) }
  return amount > 0 ? { id: null, name: null, type: order.order_discount_type || "percentage", value: null } : null
}

function orderView(order, refs, currency, remainingAmount = 0, receipts = new Map(), refundEntry = null) {
  const items = [...(order.OrderItems || [])].sort((a, b) => a.item_number - b.item_number)
  const surcharge = num(order.payment_gst_amount) ?? 0
  const orderDiscount = num(order.discount_amount) ?? 0
  const coupon = num(order.coupon_discount_amount) ?? 0
  return {
    id: order.order_number,
    client_local_id: order.client_local_id || null,
    device_uid: order.device_uid || null,
    local_receipt_number: order.local_receipt_number || null,
    receiptId: receipts.get(order.id) ?? null,
    location: refs.location(order.location_id),
    staff: refs.staff(order.cashier_id),
    customer: refs.customer(order.customer_id),
    batch: refs.batch(order.register_session_id),
    is_custom: Boolean(order.is_custom),
    tax_exempt: Boolean(order.tax_exempt),
    discount_exempt: Boolean(order.discount_exempt),
    order_items: items.map((item) => orderItemView(item, refs, refundEntry)),
    // The bundles used: [{ id, name, reward_type, value }].
    bundles: parseList(order.bundles).map((bundle) => ({ id: bundle.id, name: bundle.name ?? null, reward_type: bundle.reward_type, value: num(bundle.value) })),
    order_discount: orderDiscountOf(order, orderDiscount),
    ...(coupon > 0 ? { coupon: { code: order.coupon_code || null, amount: coupon } } : {}),
    // Per method: its share of the bill, its part of the tax (null = not known, older sales), what it paid and
    // handed over. surcharge_*: only on a sale from before a tax had a rate per method.
    payments: paymentSplitsOf(order).map((row) => {
      const surchargeAmount = num(row.gst_amount) ?? 0
      const type = row.surcharge_type || (Number(row.gst_percent) > 0 ? "percentage" : null)
      return {
        method: row.method,
        client_local_id: row.client_local_id ?? null,
        bill_amount: num(row.bill_share) ?? Number(((Number(row.amount) || 0) - surchargeAmount).toFixed(2)),
        tax_amount: row.tax_amount == null ? null : num(row.tax_amount),
        surcharge_active: row.surcharge_active == null ? surchargeAmount > 0 : Boolean(row.surcharge_active),
        type,
        value: num(row.surcharge_value ?? (Number(row.gst_percent) > 0 ? row.gst_percent : null)) ?? 0,
        surcharge_amount: surchargeAmount,
        amount: num(row.amount),
        paid: num(row.paid ?? row.amount),
      }
    }),
    summary: {
      currency,
      total_items: items.length,
      gross_amount: num(order.gross_amount) ?? 0,
      // The lines' discounts together (each line's are in order_items[].discount).
      items_discount_amount: num(order.line_discount_amount) ?? 0,
      subtotal: num(order.subtotal) ?? 0,
      order_discount_amount: orderDiscount,
      // The lines' taxes only; the payment surcharges are surcharge_amount.
      tax_amount: Number(((Number(order.tax_amount) || 0) - surcharge).toFixed(2)),
      surcharge_amount: surcharge,
      total_amount: num(order.total_amount),
    },
    payment_method: order.payment_method,
    amount_paid: num(order.amount_paid),
    change_due: num(order.change_due),
    // Udhaar still owed on this sale (payment_status partial); 0 when fully paid.
    remaining_amount: remainingAmount,
    payment_status: order.payment_status,
    order_status: order.order_status,
    // What was given back (every partial and complete refund added up); the refunds themselves are in refunds.
    is_refunded: Boolean(refundEntry?.count),
    refund_status: order.order_status === "refunded" ? "full" : refundEntry?.count ? "partial" : "none",
    refund_count: refundEntry?.count || 0,
    refund_amount: money2(refundEntry?.amount),
    refund_tax: money2(refundEntry?.tax),
    refund_discount_amount: money2(refundEntry?.discount_amount),
    refund_total: money2(refundEntry?.total),
    fbr_invoice_enabled: Boolean(order.fbr_invoice_enabled),
    fbr_tax_amount: num(order.fbr_tax_amount),
    cancel_reason: order.cancel_reason || order.void_reason || null,
    cancelled_by: refs.staff(order.cancelled_by),
    placed_at: order.placed_at,
    synced_at: order.synced_at || null,
    channel: order.channel,
    is_pos_visible: Boolean(order.is_pos_visible),
    is_web_visible: Boolean(order.is_web_visible),
  }
}

/** Each order's sale receipt number (the first receipt of the order that is not a refund's). */
async function saleReceiptNumbers(orderIds) {
  if (!orderIds.length) return new Map()
  const [receipts, refunds] = await Promise.all([
    Receipt.findAll({ where: { order_id: { [Op.in]: orderIds } }, attributes: ["id", "order_id", "receipt_number"], order: [["receipt_number", "ASC"]] }),
    OrderRefund.findAll({ where: { order_id: { [Op.in]: orderIds } }, attributes: ["receipt_id"] }),
  ])
  const refundReceipts = new Set(refunds.map((row) => row.receipt_id).filter(Boolean))
  const out = new Map()
  for (const row of receipts) {
    if (refundReceipts.has(row.id) || out.has(row.order_id)) continue
    out.set(row.order_id, row.receipt_number)
  }
  return out
}

// ---- Refunds ----

/**
 * Refunds by UUID, in the given order — the POS shape, short numbers only: one refund per order
 * with its lines; amount = goods after discount, tax = line taxes, surcharge = payment surcharges,
 * total = what went back. Older refunds (made before the till sent the figures) read the same way.
 */
export async function posRefunds(refundIds) {
  const ids = [...new Set(refundIds.filter(Boolean))]
  if (!ids.length) return []
  const refunds = byIds(await OrderRefund.findAll({ where: { id: { [Op.in]: ids } }, include: [{ model: OrderRefundItem }] }), ids)
  const lines = refunds.flatMap((refund) => refund.OrderRefundItems || [])
  const [orders, soldLines] = await Promise.all([
    Order.findAll({ where: { id: { [Op.in]: refunds.map((refund) => refund.order_id) } }, attributes: ["id", "customer_id"] }),
    OrderItem.findAll({
      where: { id: { [Op.in]: lines.map((line) => line.order_item_id).filter(Boolean) } },
      attributes: ["id", "item_number", "sale_unit", "pack_size", "pack_price", "custom_category"],
    }),
  ])
  const customerOf = new Map(orders.map((row) => [row.id, row.customer_id]))
  const sold = new Map(soldLines.map((row) => [row.id, row]))
  const refs = await new Refs().loadAll({
    user: refunds.map((refund) => refund.cashier_id),
    order: refunds.map((refund) => refund.order_id),
    receipt: refunds.map((refund) => refund.receipt_id),
    location: refunds.map((refund) => refund.location_id),
    batch: refunds.map((refund) => refund.register_session_id),
    customer: refunds.map((refund) => customerOf.get(refund.order_id)),
    product: lines.map((line) => line.product_id),
  })
  const currency = await currencyFor(refunds.map((refund) => refund.store_id))
  return refunds.map((refund) => {
    const total = num(refund.amount) ?? 0
    // How it was paid back: [{ method, return_amount }] (credit = off the udhaar).
    const paid = Array.isArray(refund.payments) ? refund.payments : [{ method: "cash", amount: total }]
    const payments = paid.map((row) => ({ method: row.method, return_amount: num(row.amount) }))
    const surcharge = refund.surcharge_amount != null ? num(refund.surcharge_amount) : Number(paid.reduce((s, row) => s + (Number(row.surcharge_amount ?? row.payment_tax_amount) || 0), 0).toFixed(2))
    const views = [...(refund.OrderRefundItems || [])]
      .sort((a, b) => a.item_number - b.item_number)
      .map((line) => {
        const item = sold.get(line.order_item_id)
        const pack = item?.sale_unit === "pack" && Number(item.pack_size) > 0
        const subtotal = num(line.subtotal) ?? 0
        const discount = num(line.discount_amount) ?? 0
        const tax = num(line.tax_amount) ?? 0
        return {
          order_item_id: item?.item_number ?? null,
          ...(line.product_id
            ? { product: { ...(refs.product(line.product_id) || { id: null, sku: null, unit: null }), title: line.title } }
            : { is_custom: true, name: line.title, category: item?.custom_category ? { id: null, name: item.custom_category } : null }),
          qty: pack ? Number((Number(line.quantity) / Number(item.pack_size)).toFixed(4)) : num(line.quantity),
          sale_unit: pack ? "pack" : "unit",
          unit_price: pack ? num(item.pack_price) : num(line.unit_price),
          gross_amount: line.gross_amount != null ? Number(line.gross_amount) : Number((subtotal + discount).toFixed(2)),
          discount_amount: discount,
          subtotal,
          tax_amount: tax,
          total: line.total != null ? Number(line.total) : Number((subtotal + tax).toFixed(2)),
          restocked: line.restocked == null ? Boolean(line.product_id) : Boolean(line.restocked),
        }
      })
    return {
      id: refund.refund_number,
      refund_type: refund.refund_type || "partial",
      client_local_id: refund.client_local_id || null,
      location: refs.location(refund.location_id),
      staff: refs.staff(refund.cashier_id),
      batch: refs.batch(refund.register_session_id),
      order: refs.order(refund.order_id),
      customer: refs.customer(customerOf.get(refund.order_id)),
      receiptId: refs.number("receipt", refund.receipt_id),
      currency: currency(refund.store_id),
      reason: refund.reason || null,
      refund_items: views,
      // The lines' discounts are in each refund_item; this is the share of the order discount given back.
      order_discount_amount: num(refund.order_discount_amount) ?? 0,
      payments,
      total_payment_surcharge_refunded: surcharge,
      total_refunded_amount: total,
      refunded_at: refund.refunded_at || refund.created_at,
      synced_at: refund.created_at,
    }
  })
}

export async function posRefund(refundId) {
  return (await posRefunds([refundId]))[0] || null
}

// ---- Receipts ----

/**
 * A sale receipt (invoice) with the order's full detail: the lines as sold with each tax by
 * source, every payment with its payment GST, and a summary of discounts and taxes.
 * See receiptView.js for the shape.
 */
async function receiptStore(storeId) {
  return Store.findByPk(storeId, { attributes: ["name", "ntn", "strn", "currency"] })
}

/** Udhaar given back by each order's refunds (the credit part of their payments). */
async function creditRefundedByOrder(orderIds) {
  const ids = [...new Set(orderIds.filter(Boolean))]
  if (!ids.length) return new Map()
  const rows = await OrderRefund.findAll({ where: { order_id: { [Op.in]: ids } }, attributes: ["order_id", "payments"] })
  const out = new Map()
  for (const row of rows) {
    const parts = Array.isArray(row.payments) ? row.payments : []
    const credit = parts.filter((part) => part.method === "credit").reduce((sum, part) => sum + Number(part.amount || 0), 0)
    out.set(row.order_id, (out.get(row.order_id) || 0) + credit)
  }
  return out
}

/** Everything a receipt / order detail prints for one order, loaded in a few queries. */
async function receiptContext(order) {
  const items = order?.OrderItems || []
  const [paymentRows, store, refs, credit] = await Promise.all([
    Payment.findAll({
      where: { order_id: order.id },
      attributes: ["id", "transaction_number", "method", "amount", "tax_amount", "status", "paid_at"],
    }),
    receiptStore(order.store_id),
    new Refs().loadAll({
      user: [order.cashier_id],
      location: [order.location_id],
      customer: [order.customer_id],
      batch: [order.register_session_id],
      product: items.map((item) => item.product_id),
    }),
    creditRefundedByOrder([order.id]),
  ])
  await refs.load("category", items.map((item) => item.category_id || refs.get("product", item.product_id)?.category_id))
  const lookups = {
    staff: (id) => refs.staff(id),
    location: (id) => refs.location(id),
    customer: (id) => refs.customer(id),
    product: (id) => {
      const ref = refs.product(id)
      return ref ? { ...ref, category_id: refs.get("product", id)?.category_id } : null
    },
    category: (id) => refs.category(id),
  }
  return { paymentRows, store, refs, lookups, creditRefunded: credit.get(order.id) || 0 }
}

export async function posReceipt(receipt) {
  const order = await Order.findByPk(receipt.order_id, { include: [{ model: OrderItem }] })
  const { paymentRows, store, lookups, creditRefunded } = await receiptContext(order)
  return buildReceiptView({ receipt, order, paymentRows, lookups, store, creditRefunded })
}

/**
 * GET /orders/:id (POS): the receipt's detail (lines with product / category / offer, taxes,
 * payments) plus the staff, batch, transactions (payment rows) and refunds of the order.
 */
export async function posOrderDetail(orderId) {
  const order = await Order.findByPk(orderId, { include: [{ model: OrderItem }] })
  if (!order) return null
  const refunds = await OrderRefund.findAll({ where: { order_id: order.id }, attributes: ["id", "receipt_id"] })
  const receipt = await Receipt.findOne({
    where: {
      order_id: order.id,
      ...(refunds.length ? { id: { [Op.notIn]: refunds.map((row) => row.receipt_id).filter(Boolean) } } : {}),
    },
    order: [["issued_at", "ASC"]],
  })
  const { paymentRows, store, refs, lookups, creditRefunded } = await receiptContext(order)
  const view = buildReceiptView({ receipt, order, paymentRows, lookups, store, creditRefunded })
  return {
    ...view,
    receipt_id: receipt?.receipt_number ?? null,
    staff: refs.staff(order.cashier_id),
    batch: refs.batch(order.register_session_id),
    is_custom: Boolean(order.is_custom),
    offer_exempt: Boolean(order.offer_exempt),
    placed_at: order.placed_at,
    cancel_reason: order.cancel_reason || order.void_reason || null,
    transactions: [...paymentRows]
      .sort((a, b) => Number(a.transaction_number || 0) - Number(b.transaction_number || 0))
      .map((row) => ({
        id: row.transaction_number,
        method: row.method,
        amount: num(row.amount),
        tax_amount: num(row.tax_amount) ?? 0,
        status: row.status,
        paid_at: row.paid_at,
      })),
    refunds: await posRefunds(refunds.map((row) => row.id)),
  }
}

export async function posRefundReceipt(refund, receipt) {
  const [lines, order, store, refs] = await Promise.all([
    OrderRefundItem.findAll({ where: { refund_id: refund.id } }),
    Order.findByPk(refund.order_id, { attributes: ["order_number"] }),
    receiptStore(refund.store_id),
    new Refs().loadAll({ user: [refund.cashier_id], location: [receipt.location_id] }),
  ])
  const soldItems = await OrderItem.findAll({
    where: { id: { [Op.in]: lines.map((line) => line.order_item_id).filter(Boolean) } },
    attributes: ["id", "item_number", "sku"],
  })
  return buildRefundReceiptView({
    receipt,
    refund: { ...refund.toJSON(), OrderRefundItems: lines },
    orderNumber: order?.order_number,
    soldItems,
    lookups: { staff: (id) => refs.staff(id), location: (id) => refs.location(id) },
    store,
  })
}

// ---- Stock ----

export async function posStockMovements(movements) {
  const refs = await new Refs().loadAll({
    product: movements.map((row) => row.product_id),
    supplier: movements.map((row) => row.supplier_id),
    user: movements.map((row) => row.staff_id),
    location: movements.map((row) => row.location_id),
  })
  // A variant's product.
  await refs.load("product", movements.map((row) => refs.get("product", row.product_id)?.parent_product_id))
  // product { id, title, sku, barcode, unit } and, for a variant, variant { id, name, sku, barcode }.
  const productOf = (id) => {
    const row = refs.get("product", id)
    const { product, variant } = refs.productAndVariant(id)
    const parent = row?.parent_product_id ? refs.get("product", row.parent_product_id) : row
    return {
      product: product ? { ...product, barcode: parent?.barcode || null } : null,
      variant: variant ? { ...variant, barcode: row?.barcode || null } : null,
    }
  }
  return movements.map((movement) => ({
    id: movement.movement_number,
    location: refs.location(movement.location_id),
    ...productOf(movement.product_id),
    supplier: refs.supplier(movement.supplier_id),
    staff: refs.staff(movement.staff_id),
    movement_type: movement.movement_type,
    reason: movement.reason,
    reason_note: movement.reason_note || null,
    // The quantity moved (signed: out is negative), and the one lot it moved: { id (lot number), qty, expiry_date }.
    qty: num(movement.qty),
    lot: movementLot(movement),
    created_at: movement.created_at,
  }))
}

export async function posStockMovement(movement) {
  return (await posStockMovements([movement]))[0]
}

/**
 * Transfers (from publicTransfer(), or rows loaded with their items): the source, and per
 * destination its products with qty / received_qty / status. A transfer with one product also keeps
 * the older flat to_location / product / qty / received_qty.
 */
export async function posTransfers(transfers) {
  const views = transfers.map((row) => (row.destinations ? row : publicTransfer(row)))
  const refs = await new Refs().loadAll({
    location: views.flatMap((view) => [view.from_location_id, ...view.destinations.map((d) => d.to_location_id)]),
    product: views.flatMap((view) => view.destinations.flatMap((d) => d.products.map((p) => p.product_id))),
    user: views.map((view) => view.created_by),
  })
  return views.map((view) => ({
    id: view.transfer_number,
    from_location: refs.location(view.from_location_id),
    status: view.status,
    destinations: view.destinations.map((dest) => ({
      to_location: refs.location(dest.to_location_id),
      status: dest.status,
      products: dest.products.map((line) => ({
        product: refs.product(line.product_id),
        qty: line.qty,
        received_qty: line.received_qty,
        // Why less arrived than was sent ("" when nothing is missing).
        loss_reason_note: line.loss_reason_note || "",
        status: line.status,
        // The lots it left from (once received): [{ id (lot number), qty, expiry_date }].
        lots: (line.lots || []).map((lot) => ({ id: lot.lot_number, qty: num(lot.qty), expiry_date: lot.expiry_date || null })),
      })),
    })),
    ...(view.product_id
      ? {
          to_location: refs.location(view.to_location_id),
          product: refs.product(view.product_id),
          qty: view.qty,
          received_qty: view.received_qty,
        }
      : {}),
    note: view.note || null,
    staff: refs.staff(view.created_by),
    created_at: view.created_at,
  }))
}

export async function posTransfer(transfer) {
  return (await posTransfers([transfer]))[0]
}

// ---- Catalog ----

/** From publicSupplier(): location_ids become location numbers, with the locations' names. */
export function posSupplier(view) {
  const locations = (view.locations || []).map((row) => ({ id: row.location_number, name: row.name || null }))
  return {
    id: view.supplier_number,
    location_scope: view.location_scope || (locations.length ? "selected" : "all"),
    locations,
    name: view.name,
    email: view.email || null,
    phone: view.phone || null,
    payment_terms: view.payment_terms || null,
    address: view.address || null,
    is_active: view.is_active,
  }
}

/** From publicCustomer(): short numbers, no UUIDs. Its id is the customer_id an udhaar order sends. */
export function posCustomer(view) {
  return {
    id: view.customer_number,
    name: view.name,
    phone: view.phone || null,
    email: view.email || null,
    location_id: view.location_number ?? null,
    total_debt: Number(view.total_debt || 0),
    remaining_debt: Number(view.remaining_debt || 0),
    advance: Number(view.advance || 0),
    debt_notes: view.debt_notes || null,
    is_active: Boolean(view.is_active),
  }
}

/** Offers (from publicOffer()) with what each one applies to and who added it. */
export async function posOffers(views) {
  const targets = (view) => view.targets || []
  const refs = await new Refs().loadAll({
    product: views.flatMap((view) => targets(view).flatMap((t) => [t.product_id, t.free_product_id])),
    category: views.flatMap((view) => targets(view).map((t) => t.category_id)),
    user: views.map((view) => view.created_by),
  })
  return views.map((view) => {
    const productRows = targets(view).filter((t) => t.product_id)
    return {
      id: view.offer_number,
      type: view.type,
      name: view.name,
      apply_to: view.apply_to,
      // Every product (with its own promo_price / free_product) and every category it applies to.
      products: productRows.map((t) => ({
        ...refs.product(t.product_id),
        // unit | pack | both on this product (the offer's sale_unit when not set on it).
        sale_unit: t.sale_unit || view.sale_unit || "both",
        promo_price: num(t.promo_price),
        promo_pack_price: num(t.promo_pack_price),
        free_product: refs.product(t.free_product_id),
      })),
      categories: targets(view).filter((t) => t.category_id).map((t) => refs.category(t.category_id)),
      discount_type: view.discount_type,
      discount_value: view.discount_value,
      // On pack products (categories too): unit | pack | both.
      sale_unit: view.sale_unit || "both",
      start_at: view.start_at,
      end_at: view.end_at,
      min_qty: view.min_qty,
      min_qty_unit: view.min_qty_unit || "unit",
      buy_qty: view.buy_qty,
      buy_unit: view.buy_unit || "unit",
      get_qty: view.get_qty,
      get_unit: view.get_unit || "unit",
      location_scope: view.location_scope || "all",
      locations: (view.locations || []).map((row) => ({ id: row.location_number ?? row.id ?? null, name: row.name || null })),
      is_active: view.is_active,
      status: view.is_active ? "active" : "inactive",
      staff: refs.staff(view.created_by),
    }
  })
}

/** One offer; createdBy / targetNumber are kept for older callers (both now come from the view). */
export async function posOffer(view) {
  return (await posOffers([view]))[0]
}

/** location_scope + location_ids: the location numbers, as sent in the request ([] for "all"). */
const posLocationScope = (view) => {
  const ids = (view.locations || []).map((row) => row.location_number).filter((id) => id != null)
  return { location_scope: view.location_scope || (ids.length ? "selected" : "all"), location_ids: ids }
}

/** From publicCategory(): every field, with the short numbers and the parent's name. */
export async function posCategories(views) {
  const refs = await new Refs().load("category", views.map((view) => view.parent_category_id))
  return views.map((view) => ({
    id: view.category_number,
    name: view.name,
    slug: view.slug,
    parent: refs.category(view.parent_category_id),
    image_url: view.image_url || null,
    description: view.description || null,
    tax_type: view.tax_type || null,
    tax_value: num(view.tax_value),
    tax_name: view.tax_name || null,
    discount_type: view.discount_type || null,
    discount_value: num(view.discount_value),
    discount_name: view.discount_name || null,
    ...posLocationScope(view),
    is_active: view.is_active,
  }))
}

export async function posCategory(view) {
  return (await posCategories([view]))[0]
}

/**
 * The live bulk discounts of the products and their category, for posProducts: per product id (UUID)
 * { category, bulks } with each bulk as { level: "bulk", id, name, sale_unit, tiers, variant_number } —
 * variant_number null = on the product (every variant), else the one variant it is on.
 * A bundle is across products and an order discount is the cashier's pick, so neither is here.
 */
async function levelsOf(views, refs) {
  const storeId = views[0]?.store_id
  const rowIds = views.flatMap((view) => [view.id, ...(view.variants || []).map((variant) => variant.id)])
  const bulks = await bulksForProducts(storeId, rowIds)
  const out = new Map()
  for (const view of views) {
    const ids = new Set([view.id, ...(view.variants || []).map((variant) => variant.id)])
    out.set(view.id, {
      category: categoryOf(view, refs),
      bulks: bulks
        .filter((bulk) => ids.has(bulk.product_id))
        .map((bulk) => ({
          level: "bulk",
          id: bulk.bulk_number,
          name: bulk.name,
          sale_unit: bulk.sale_unit,
          tiers: bulk.tiers,
          variant_number: bulk.product_id === view.id ? null : (view.variants || []).find((variant) => variant.id === bulk.product_id)?.variant_number ?? null,
        })),
    })
  }
  return out
}

/** One discount of a list: { level, name, type, value } (applies_to only when it is not all). */
const discountEntry = (level, discount) => ({
  level,
  name: discount.name || null,
  type: discount.type,
  value: Number(discount.value),
  ...(discount.applies_to && discount.applies_to !== "all" ? { applies_to: discount.applies_to } : {}),
})

/** One tax of a list: { level, [id,] name, type, value } (id is the tax number of a store tax). */
const taxEntry = (level, tax) => ({
  level,
  ...(level === "store" ? { id: tax.id ?? null } : {}),
  name: tax.name || null,
  type: tax.type,
  // A store tax: value = the cash rate, method_values = the methods with another one ({ card: 8 }; null = none).
  value: Number(tax.value),
  ...(level === "store" ? { method_values: tax.method_values || null } : {}),
})

/**
 * GET /products: every detail of a product, its variants inside, without any stock. Every discount and
 * tax that applies is listed on the thing that is sold: on each variant (a product with variants has no
 * discounts / taxes of its own), or on the product when it has no variants.
 *   discounts: variant (its own, replaces the product's) | product | category | bulk
 *   taxes: store (Taxes page) | category | product | variant
 * pack_/unit_ discount_value and tax_value are what ONE pack / ONE unit is cut / charged once the
 * product / variant and category discounts (a bulk discount depends on the qty, so it is not in them)
 * and then all the taxes are worked out.
 */
export async function posProducts(views) {
  const refs = await new Refs().loadAll({ category: views.map((view) => view.category_id) })
  const levels = await levelsOf(views, refs)
  const currency = await currencyFor(views.map((view) => view.store_id))
  // discount = { type, value, applies_to } this row is sold with (a variant: its own or its product's), or null.
  const figuresOf = (row, view, discount) =>
    figures(row, {
      discountRule: discount
        ? { has_product_discount: true, discount_type: discount.type, discount_value: discount.value, discount_applies_to: discount.applies_to || "all", is_weight_based: row.is_weight_based }
        : {},
      category: levels.get(view.id).category,
      isWeightBased: Boolean(row.is_weight_based),
    })
  const variantDiscount = (row, view) => effectiveDiscount(row, view)
  const bulkOf = (level, variantNumber) =>
    level.bulks.filter((bulk) => bulk.variant_number == null || bulk.variant_number === variantNumber).map(({ variant_number: _variant, ...bulk }) => bulk)
  // Every discount / tax of a product without variants, or of one variant (its own row, its product's view).
  const discountsOf = (level, own, bulks) => [
    ...(own ? [discountEntry(own.source || "product", own)] : []),
    ...(level.category?.discount ? [discountEntry("category", level.category.discount)] : []),
    ...bulks,
  ]
  const taxesOf = (level, store, product, variant) => [
    ...(store || []).map((tax) => taxEntry("store", tax)),
    ...(level.category?.tax ? [taxEntry("category", level.category.tax)] : []),
    ...(product || []).map((tax) => taxEntry("product", tax)),
    ...(variant || []).map((tax) => taxEntry("variant", tax)),
  ]
  return views.map((view) => {
    const level = levels.get(view.id)
    const ownDiscount = view.has_product_discount && view.discount_type && view.discount_value != null
      ? { type: view.discount_type, value: view.discount_value, applies_to: view.discount_applies_to || "all" }
      : null
    const productFigures = view.has_variants ? null : figuresOf(view, view, ownDiscount)
    return {
      id: view.product_number,
      title: view.title,
      // A product with variants lists them (total_variants = how many); null without.
      has_variants: Boolean(view.has_variants),
      total_variants: view.has_variants ? (view.variants || []).length : null,
      // id = the variant's number inside this product (1, 2, 3…), sent as variant_id with the product's id.
      variants: (view.variants || []).map((row) => ({
        id: row.variant_number,
        name: row.name,
        sku: row.sku,
        barcode: row.barcode,
        cost_price: row.cost_price,
        selling_price: row.selling_price,
        is_pack_product: Boolean(row.is_pack_product),
        pack_size: row.pack_size ?? null,
        pack_cost_price: num(row.pack_cost_price),
        pack_selling_price: num(row.pack_selling_price),
        sell_loose: Boolean(row.sell_loose),
        is_weight_based: Boolean(row.is_weight_based),
        // Its own low stock level and what it counts (pack | unit).
        low_stock_threshold: num(row.low_stock_threshold),
        low_stock_unit: row.low_stock_unit ?? thresholdUnit(row),
        // Its own image; null = use the product's image.
        image: row.image || null,
        // The colours it comes in (hex codes).
        colors: row.colors || [],
        // Every discount and tax this variant is sold with, by level (see above).
        discounts: discountsOf(level, variantDiscount(row, view), bulkOf(level, row.variant_number)),
        taxes: taxesOf(level, row.store_taxes, view.taxes, Array.isArray(row.variant_taxes) ? row.variant_taxes : []),
        // Per ONE pack / ONE unit, every discount and tax above worked out.
        ...figuresOf(row, view, variantDiscount(row, view)),
        is_active: row.is_active,
      })),
      slug: view.slug,
      category: refs.category(view.category_id),
      sku: view.sku,
      barcode: view.barcode,
      image: view.featured_image || null,
      // The colours it comes in (hex codes); with variants each variant has its own.
      colors: view.colors || [],
      description: view.description || null,
      unit: view.unit,
      // The store's currency (code, e.g. PKR): every price and amount of the product is in it.
      currency: currency(view.store_id),
      cost_price: num(view.cost_price),
      selling_price: num(view.selling_price),
      is_pack_product: Boolean(view.is_pack_product),
      pack_size: view.pack_size ?? null,
      pack_cost_price: num(view.pack_cost_price),
      pack_selling_price: num(view.pack_selling_price),
      sell_loose: Boolean(view.sell_loose),
      is_weight_based: Boolean(view.is_weight_based),
      // true when a live bulk discount is on it (or on one of its variants).
      has_bulk_discount: level.bulks.length > 0,
      low_stock_threshold: num(view.low_stock_threshold),
      // What the low stock level counts (pack | unit); null with variants (each variant has its own).
      low_stock_unit: view.has_variants ? null : thresholdUnit(view),
      total_price_each_unit: num(view.total_price_each_unit),
      total_pack_price: num(view.total_pack_price),
      // A product without variants carries its own figures (per one pack / one unit); with variants each variant does.
      ...(productFigures || {}),
      has_product_discount: Boolean(view.has_product_discount),
      // What was set on the product itself (discounts / taxes list everything that applies). With variants they reach every variant.
      product_discount: ownDiscount ? { name: view.discount_name || null, type: ownDiscount.type, value: Number(ownDiscount.value), applies_to: ownDiscount.applies_to } : null,
      product_taxes: (view.taxes || []).map((tax) => ({ name: tax.name || null, type: tax.type, value: Number(tax.value) })),
      // A product without variants: every discount that applies to it (product, category, bulk). With variants: on each variant.
      ...(view.has_variants ? {} : { discounts: discountsOf(level, ownDiscount ? { ...ownDiscount, name: view.discount_name, source: "product" } : null, bulkOf(level, null)) }),
      has_product_tax: (view.taxes || []).length > 0,
      // A product without variants: every tax that applies to it (store, category, product). With variants: on each variant.
      ...(view.has_variants ? {} : { taxes: taxesOf(level, view.store_taxes, view.taxes, []) }),
      ...posLocationScope(view),
      // The locations holding its stock: all (every one it is sold at) or selected + their numbers.
      stock_scope: view.stock_scope || "all",
      stock_location_ids: (view.stock_locations || []).map((row) => row.location_number),
      is_active: Boolean(view.is_active),
      is_pos_visible: view.is_pos_visible !== false,
      is_web_visible: view.is_web_visible !== false,
      is_published: Boolean(view.is_published),
    }
  })
}

export async function posProduct(view) {
  return (await posProducts([view]))[0]
}
