import { Op } from "sequelize"
import { Offer } from "../offers/offer.model.js"
import { discountAppliesTo, saleKind } from "../catalog/discountAppliesTo.js"
import { OfferTarget } from "../offers/offerTarget.model.js"
import { OfferLocation } from "../offers/offerLocation.model.js"
import { ProductBulkTier } from "../catalog/productBulkTier.model.js"
import { getShipping } from "../stores/store.service.js"
import { methodValuesOf, taxValueFor } from "../taxes/taxMethods.js"
import { AppError } from "../../shared/errors/AppError.js"

export function money(value) {
  return Number(Number(value || 0).toFixed(2))
}

export function applyDiscount(base, type, value) {
  const amount = Number(value || 0)
  if (!type || amount <= 0) return 0
  if (type === "percentage") return money(Math.min(base, (base * amount) / 100))
  return money(Math.min(base, amount))
}

function categoryOf(product, category) {
  return category || product?.Category || product?.category || null
}

/**
 * Discount on one unit: the product's own discount, then the category's discount on what is
 * left (both apply, one after the other: 100 → 5% → 95 → 5% → 90.25). Each is capped so the
 * price never goes below 0.
 */
export function productUnitDiscount(product, category, kind) {
  const { own, fromCategory } = unitDiscountParts(product, category, kind)
  return money(own + fromCategory)
}

/**
 * The two parts of productUnitDiscount: the product's own and the category's (per unit). kind =
 * how the line is sold (pack | loose | weight): the product's own discount is taken only when its
 * discount_applies_to covers it (all, or that kind).
 */
export function unitDiscountParts(product, category, kind) {
  const list = Number(product.selling_price || 0)
  const own = product.has_product_discount && discountAppliesTo(product.discount_applies_to, kind)
    ? applyDiscount(list, product.discount_type, product.discount_value)
    : 0
  const cat = categoryOf(product, category)
  const fromCategory =
    cat?.discount_type && cat.discount_value != null
      ? applyDiscount(money(list - own), cat.discount_type, cat.discount_value)
      : 0
  return { own, fromCategory, category: cat }
}

/**
 * The catalog discount of one whole pack, taken off the pack price (a pack that is also sold loose
 * has its own pack price, so a percentage is on the pack price, not on unit price x pack size).
 * A fixed discount is per unit, so a pack gets it x pack_size. Product first, then the category.
 */
export function packDiscountParts(product, category, packPrice, packSize) {
  const own =
    product.has_product_discount && discountAppliesTo(product.discount_applies_to, "pack")
      ? applyDiscount(packPrice, product.discount_type, product.discount_type === "fixed" ? Number(product.discount_value) * packSize : product.discount_value)
      : 0
  const cat = categoryOf(product, category)
  const fromCategory =
    cat?.discount_type && cat.discount_value != null
      ? applyDiscount(money(packPrice - own), cat.discount_type, cat.discount_type === "fixed" ? Number(cat.discount_value) * packSize : cat.discount_value)
      : 0
  return { own, fromCategory, category: cat }
}

export function priceAfterProductDiscount(product, category, kind) {
  return money(Number(product.selling_price || 0) - productUnitDiscount(product, category, kind))
}

export function bogoFreeQty(qty, buy_qty, get_qty) {
  const buy = Number(buy_qty)
  const get = Number(get_qty)
  if (!buy || !get || buy < 1 || get < 1) return 0
  const group = buy + get
  return Math.floor(Number(qty) / group) * get
}

function targetMatches(target, product) {
  if (target.product_id && target.product_id === product.id) return true
  if (target.category_id && target.category_id === product.category_id) return true
  return false
}

export function offerIsLive(offer, { locationId, now = new Date() } = {}) {
  if (!offer.is_active) return false
  // location_scope "selected": only at the locations in offer_locations.
  if (offer.location_scope === "selected") {
    const links = offer.offerLocations || []
    if (!links.some((link) => link.location_id === locationId)) return false
  }
  if (offer.start_at && now < new Date(offer.start_at)) return false
  if (offer.end_at && now > new Date(offer.end_at)) return false
  return true
}

function matchingTargets(offer, product) {
  return (offer.OfferTargets || offer.targets || [])
    .filter((target) => targetMatches(target, product))
    .sort((a, b) => (b.product_id === product.id) - (a.product_id === product.id))
}

/**
 * Whether an offer covers this sale: on a pack product its sale_unit (the target's own, else the
 * offer's) must be both or the way the line is sold (unit / pack). Other products: always.
 */
function coversSaleUnit(offer, target, product, saleUnit) {
  if (!product.is_pack_product) return true
  const unit = target?.sale_unit || offer.sale_unit || "both"
  return unit === "both" || unit === saleUnit
}

function offerUnitAfterDiscount(base, offer, target, { byPack = false, packSize = 1 } = {}) {
  if (offer.type === "flash_sale") {
    // The pack's own promo price, else the unit's promo price × pack size.
    const promo = byPack
      ? target?.promo_pack_price ?? (target?.promo_price != null ? Number(target.promo_price) * packSize : null)
      : target?.promo_price
    if (promo != null) return money(Math.min(base, Number(promo)))
  }
  if (offer.discount_type && offer.discount_value != null) {
    return money(base - applyDiscount(base, offer.discount_type, offer.discount_value))
  }
  return base
}

function bestBulkUnit(base, qty, productTiers, bulkOffers, product, sale = {}) {
  let best = { unit: base, source: null, savings: 0 }
  // Quantities counted in units and in full packs, whichever way the line is sold.
  const size = Number(sale.packSize) || 1
  const units = sale.byPack ? Number(qty) * size : Number(qty)
  const packs = sale.byPack ? Number(qty) : size > 1 ? Math.floor(Number(qty) / size) : 0

  if (productTiers?.length) {
    const eligible = productTiers
      .filter((tier) => units >= Number(tier.min_qty))
      .sort((a, b) => Number(b.min_qty) - Number(a.min_qty))
    if (eligible[0]) {
      const unit = money(
        base - applyDiscount(base, eligible[0].discount_type, eligible[0].discount_value)
      )
      const savings = money((base - unit) * Number(qty))
      if (savings > best.savings) {
        best = { unit, source: "product_bulk", savings, tier: eligible[0] }
      }
    }
  }

  for (const offer of bulkOffers || []) {
    const counted = offer.min_qty_unit === "pack" ? packs : units
    if (offer.min_qty != null && counted < Number(offer.min_qty)) continue
    const target = matchingTargets(offer, product)[0]
    const unit = offerUnitAfterDiscount(base, offer, target, sale)
    const savings = money((base - unit) * Number(qty))
    if (savings > best.savings) {
      best = { unit, source: "offer_bulk", savings, offer }
    }
  }

  return best
}

/**
 * saleUnit "pack": quantity = packs and the line is priced by the pack (pack price, the offer's pack
 * promo price, a fixed discount per pack); the saved line keeps quantity in units.
 */
export function priceCatalogLine({
  product,
  quantity,
  weight,
  offers = [],
  bulkTiers = [],
  locationId,
  now = new Date(),
  saleUnit = "unit",
}) {
  const packSize = Number(product.pack_size)
  const byPack = saleUnit === "pack" && Boolean(product.is_pack_product) && packSize >= 2
  const sale = { byPack, packSize: byPack ? packSize : 1 }
  const qty =
    product.is_weight_based && weight != null && !byPack ? Number(weight) : Number(quantity)
  if (!qty || qty <= 0) {
    throw new Error("quantity must be > 0")
  }

  const unitList = money(product.selling_price)
  const list = byPack ? money(product.pack_selling_price ?? unitList * packSize) : unitList
  const kind = saleKind(product, byPack)
  const category = product.Category || product.category
  // The catalog discount: per unit; a pack is discounted on its own pack price. parts are per unit.
  let parts
  let afterProduct
  if (byPack) {
    const pack = packDiscountParts(product, category, list, packSize)
    parts = { own: pack.own / packSize, fromCategory: pack.fromCategory / packSize, category: pack.category }
    afterProduct = money(list - pack.own - pack.fromCategory)
  } else {
    parts = unitDiscountParts(product, category, kind)
    afterProduct = priceAfterProductDiscount(product, category, kind)
  }
  const live = offers.filter((offer) => offerIsLive(offer, { locationId, now }))
  const matching = live.filter((offer) =>
    matchingTargets(offer, product).some((target) => coversSaleUnit(offer, target, product, saleUnit))
  )
  // Where the catalog discount comes from — by the amounts actually taken off (a 0% discount
  // is no discount).
  const catalogSource = parts.own > 0
    ? parts.fromCategory > 0
      ? "product+category"
      : "product"
    : parts.fromCategory > 0
      ? "category"
      : "list"

  const candidates = [
    {
      unit: afterProduct,
      discount: money((list - afterProduct) * qty),
      offer_id: null,
      source: catalogSource,
    },
  ]

  for (const offer of matching.filter((row) =>
    ["flash_sale", "promotional"].includes(row.type)
  )) {
    const target = matchingTargets(offer, product)[0]
    const unit = offerUnitAfterDiscount(list, offer, target, sale)
    candidates.push({
      unit,
      discount: money((list - unit) * qty),
      offer_id: offer.id,
      offer,
      target,
      source: offer.type,
    })
  }

  const bulkOffers = matching.filter((row) => row.type === "bulk_discount")
  const tiers = product.has_bulk_discount ? bulkTiers : []
  const bulk = bestBulkUnit(list, qty, tiers, bulkOffers, product, sale)
  if (bulk.source) {
    candidates.push({
      unit: bulk.unit,
      discount: money((list - bulk.unit) * qty),
      offer_id: bulk.offer?.id || null,
      offer: bulk.offer || null,
      source: bulk.source,
    })
  }

  for (const offer of matching.filter((row) => row.type === "bogo")) {
    // Priced here when what is bought and what is free are both counted the way the line is sold
    // (a buy-a-pack-get-a-unit offer is priced by the POS).
    const lineUnit = byPack ? "pack" : "unit"
    if ((offer.buy_unit || "unit") !== lineUnit || (offer.get_unit || "unit") !== lineUnit) continue
    const free = bogoFreeQty(qty, offer.buy_qty, offer.get_qty)
    const paidQty = qty - free
    const line = money(list * paidQty)
    const discount = money(list * qty - line)
    candidates.push({
      unit: list,
      discount,
      offer_id: offer.id,
      offer,
      source: "bogo",
      free_qty: free,
    })
  }

  candidates.sort((a, b) => b.discount - a.discount || a.unit - b.unit)
  const best = candidates[0]
  const line_subtotal = money(list * qty - best.discount)
  // Saved in units: a pack line keeps the packs, the pack size and the pack price as well.
  const units = byPack ? qty * packSize : qty

  return {
    product_id: product.id,
    title: product.title,
    sku: product.sku,
    barcode: product.barcode,
    unit: product.unit,
    is_weight_based: Boolean(product.is_weight_based),
    weight: product.is_weight_based && !byPack ? qty : null,
    qty_packs: byPack
      ? qty
      : product.is_pack_product && product.pack_size
        ? Math.floor(qty / Number(product.pack_size))
        : null,
    sale_unit: byPack ? "pack" : "unit",
    pack_size: byPack ? packSize : null,
    pack_price: byPack ? list : null,
    quantity: units,
    unit_price: byPack ? money(list / packSize) : list,
    cost_price: money(product.cost_price),
    discount_amount: best.discount,
    subtotal: line_subtotal,
    offer_id: best.offer_id,
    pricing_source: best.source,
    discount_source: discountSource(best.source),
    // The offer that priced this line, as it was at the sale (kept on the order line).
    offers: best.offer ? [offerSnapshot(best.offer, best.target, best.discount)] : [],
    free_qty: (best.free_qty || 0) * (byPack ? packSize : 1),
    // The product / category discount, when it (and not an offer) priced the line.
    product_discount:
      CATALOG_SOURCES.includes(best.source) && parts.own > 0
        ? discountSnapshot(product.discount_name, product.discount_type, product.discount_value, parts.own * units)
        : null,
    category_discount:
      CATALOG_SOURCES.includes(best.source) && parts.fromCategory > 0
        ? discountSnapshot(
            parts.category?.discount_name,
            parts.category?.discount_type,
            parts.category?.discount_value,
            parts.fromCategory * units
          )
        : null,
  }
}

const CATALOG_SOURCES = ["product", "category", "product+category"]

function discountSnapshot(name, type, value, amount) {
  return { name: name || null, type: type || null, value: value == null ? null : Number(value), amount: money(amount) }
}

/** Where a line's discount came from: none | product | category | product+category | bulk_tier | offer | custom. */
export function discountSource(pricingSource) {
  if (["flash_sale", "promotional", "bogo", "offer_bulk"].includes(pricingSource)) return "offer"
  if (pricingSource === "product_bulk") return "bulk_tier"
  if (pricingSource === "list" || !pricingSource) return "none"
  return pricingSource
}

/** An offer as it was when it priced a line: { id (offer number), name, type, …, amount saved }. */
export function offerSnapshot(offer, target, amount) {
  return {
    id: offer.offer_number ?? null,
    name: offer.name || null,
    type: offer.type,
    discount_type: offer.discount_type || null,
    discount_value: offer.discount_value == null ? null : Number(offer.discount_value),
    min_qty: offer.min_qty == null ? null : Number(offer.min_qty),
    buy_qty: offer.buy_qty == null ? null : Number(offer.buy_qty),
    get_qty: offer.get_qty == null ? null : Number(offer.get_qty),
    promo_price: target?.promo_price == null ? null : Number(target.promo_price),
    amount: money(amount),
  }
}

export function priceCustomLine(item) {
  const qty = Number(item.quantity)
  if (!qty || qty <= 0) throw new Error("quantity must be > 0")
  const unit_price = money(item.unit_price)
  const discount_amount = money(item.discount_amount || 0)
  return {
    product_id: null,
    title: String(item.title || "").trim(),
    sku: item.sku || null,
    barcode: item.barcode || null,
    unit: item.unit || null,
    is_weight_based: false,
    weight: null,
    qty_packs: null,
    quantity: qty,
    unit_price,
    cost_price: money(item.cost_price || 0),
    discount_amount,
    subtotal: money(unit_price * qty - discount_amount),
    offer_id: null,
    pricing_source: "custom",
  }
}

/** A product's taxes as a clean list: [{ name, type: percentage | fixed, value }]. */
export function productTaxList(product) {
  const raw = product?.taxes
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? safeParse(raw) : []
  return list
    .filter((tax) => tax && (tax.type === "percentage" || tax.type === "fixed") && tax.value != null)
    .map((tax) => ({ name: tax.name || "Tax", type: tax.type, value: Number(tax.value) }))
}

function safeParse(text) {
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * The store as pricing reads it: taxes always worked out (each tax has its own on / off), no
 * store-wide sales tax (Taxes page taxes replace it) and no charge on top for the payment method: a
 * tax has its own rate per method. The store's old settings stay in the database.
 */
export function pricingStore(store) {
  const json = store?.toJSON ? store.toJSON() : store
  return { ...json, charge_tax_on_sales: true, sales_tax_enabled: false }
}

/** One tax on a base: a percentage of it, or a fixed amount per unit. */
export function taxOn(base, type, value, units = 1) {
  const amount = Number(value || 0)
  if (!type || amount <= 0) return 0
  return type === "percentage" ? money((Number(base) * amount) / 100) : money(amount * Number(units || 1))
}

/**
 * Taxes of one sale line, each on the line's taxable amount (after discounts) — they do not
 * stack on each other:
 * - product taxes: every tax in the product's list
 * - category tax: the category's single tax
 * - sales tax: the store's sales_tax_rate, while sales_tax_enabled is on
 * A fixed tax is per unit (× qty). Nothing applies while the store's charge_tax_on_sales is off.
 * method: what the line is paid with — a Taxes page tax can have another rate for it (method_values);
 * without one the cash rate (value) is used.
 */
export function lineTaxBreakdown(store, product, category, taxable, qty = 1, method = null) {
  // The product's own taxes, then the Taxes page taxes that apply to it (product.store_taxes).
  const own = productTaxList(product)
  const storeTaxes = (product?.store_taxes || []).filter((tax) => tax && tax.type && tax.value != null)
  const taxes = [
    ...own,
    ...storeTaxes.map((tax) => {
      const byMethod = method ? null : methodValuesOf(tax)
      return { name: tax.name || "Tax", type: tax.type, value: taxValueFor(tax, method), ...(byMethod ? { method_values: byMethod } : {}) }
    }),
  ]
  const breakdown = {
    // Every tax of the line with its level, as it is saved on a sale: [{ id?, level, name, type, rate, amount }].
    line_taxes: [],
    product_taxes: taxes.map((tax) => ({ ...tax, amount: 0 })),
    category_tax_type: category?.tax_type || null,
    category_tax_value: category?.tax_value == null ? null : Number(category.tax_value),
    sales_tax_rate: store?.sales_tax_rate == null ? null : Number(store.sales_tax_rate),
    product_tax_amount: 0,
    category_tax_amount: 0,
    sales_tax_amount: 0,
    tax_amount: 0,
  }
  if (!store?.charge_tax_on_sales) return breakdown

  const base = money(taxable)
  breakdown.product_taxes = taxes.map((tax) => ({ ...tax, amount: taxOn(base, tax.type, tax.value, qty) }))
  breakdown.product_tax_amount = money(
    breakdown.product_taxes.reduce((sum, tax) => sum + tax.amount, 0)
  )
  if (category?.tax_type && category.tax_value != null) {
    breakdown.category_tax_amount = taxOn(base, category.tax_type, category.tax_value, qty)
  }
  // Sales tax: only while the store has it switched on.
  if (store.sales_tax_enabled !== false && store.sales_tax_rate != null && Number(store.sales_tax_rate) > 0) {
    breakdown.sales_tax_amount = taxOn(base, "percentage", store.sales_tax_rate)
  }

  breakdown.tax_amount = money(
    breakdown.product_tax_amount + breakdown.category_tax_amount + breakdown.sales_tax_amount
  )
  breakdown.line_taxes = [
    ...breakdown.product_taxes.map((tax, index) => ({
      id: index < own.length ? null : storeTaxes[index - own.length].id ?? null,
      level: index < own.length ? "product" : "store",
      name: tax.name,
      type: tax.type,
      rate: tax.value,
      amount: tax.amount,
    })),
    ...(breakdown.category_tax_amount > 0
      ? [{ id: null, level: "category", name: category.tax_name || null, type: category.tax_type, rate: Number(category.tax_value), amount: breakdown.category_tax_amount }]
      : []),
    ...(breakdown.sales_tax_amount > 0
      ? [{ id: null, level: "sales", name: "Sales Tax", type: "percentage", rate: Number(store.sales_tax_rate), amount: breakdown.sales_tax_amount }]
      : []),
  ]
  return breakdown
}

export function lineTaxAmount(store, product, category, taxable, qty = 1, method = null) {
  return lineTaxBreakdown(store, product, category, taxable, qty, method).tax_amount
}

export function quoteShipping(channel, rule, afterDiscounts) {
  if (channel !== "web") return 0
  if (!rule) return 0
  const flat = money(rule.flat_fee)
  const freeOver = rule.free_over_amount == null ? null : Number(rule.free_over_amount)
  if (freeOver != null && Number(afterDiscounts) >= freeOver) return 0
  return flat
}

const CREDIT = "credit"

/**
 * The tax of one line paid by several methods: each part of the bill has its own rate. parts =
 * [{ method, share }] (shares add up to 1), taxOf(method) = the line's breakdown if that method paid it
 * all. A tax's by_method lists what each part was charged; the last part takes the rounding, so the
 * parts always add up to the tax.
 */
function mergeLineTax(parts, taxOf, taxable) {
  const breakdowns = parts.map((part) => taxOf(part.method))
  const base = breakdowns[0]
  const split = (amounts) => {
    const total = money(amounts.reduce((sum, amount, i) => sum + amount * parts[i].share, 0))
    const shares = amounts.map((amount, i) => money(amount * parts[i].share))
    shares[shares.length - 1] = money(total - shares.slice(0, -1).reduce((sum, value) => sum + value, 0))
    return { total, shares }
  }
  const partTax = parts.map(() => 0)
  const line_taxes = base.line_taxes.map((tax, index) => {
    const { total, shares } = split(breakdowns.map((row) => row.line_taxes[index].amount))
    shares.forEach((amount, i) => (partTax[i] = money(partTax[i] + amount)))
    return {
      ...tax,
      amount: total,
      by_method: parts.map((part, i) => ({
        method: part.method,
        value: breakdowns[i].line_taxes[index].rate,
        taxable: money(taxable * part.share),
        amount: shares[i],
      })),
    }
  })
  const sumLevel = (...levels) => money(line_taxes.filter((tax) => levels.includes(tax.level)).reduce((sum, tax) => sum + tax.amount, 0))
  const product_tax_amount = sumLevel("product", "store")
  const category_tax_amount = sumLevel("category")
  const sales_tax_amount = sumLevel("sales")
  return {
    breakdown: {
      ...base,
      line_taxes,
      product_taxes: line_taxes
        .filter((tax) => tax.level === "product" || tax.level === "store")
        .map((tax) => ({ name: tax.name, type: tax.type, value: tax.rate, amount: tax.amount })),
      product_tax_amount,
      category_tax_amount,
      sales_tax_amount,
      tax_amount: money(product_tax_amount + category_tax_amount + sales_tax_amount),
    },
    partTax,
  }
}

/**
 * The tax of a sale by how it is paid. goods = the bill before tax (after discounts, with shipping);
 * lines = [{ taxable, taxOf(method) }]. Each payment pays a share of the bill, taxed at its own rate:
 *   amount (what the method pays) = bill_share (before tax) + tax_amount
 * A row says its bill_share, or its amount (tax included: 540 by card at 8% is 500 + 40). The first
 * cash row (or a lone row) covers what is left. Only cash can be overpaid: paid − amount is its change.
 * A share no payment covers is udhaar, taxed at the cash rate.
 */
export function splitMethodTax({ goods, lines, payments, paymentMethod }) {
  const total = money(goods)
  const cache = new Map()
  const taxIf = (method) => {
    if (!cache.has(method)) cache.set(method, money(lines.reduce((sum, line) => sum + line.taxOf(method).tax_amount, 0)))
    return cache.get(method)
  }
  const rows = payments?.length
    ? payments
    : paymentMethod && paymentMethod !== "mixed"
      ? [{ method: paymentMethod }]
      : []
  const allBy = (method) => total + taxIf(method)
  const partOf = (amount, method) => (allBy(method) > 0 ? Number(amount) / allBy(method) : 0)
  const tooMuch = () => new AppError("Payments are more than the bill; only cash can be overpaid", 400)

  // The row that covers the rest of the bill: the first cash row without a bill_share, else a lone row.
  let rest = rows.findIndex((row) => row.method === "cash" && row.bill_share == null)
  if (rest < 0 && rows.length === 1 && rows[0].bill_share == null) rest = 0

  const shares = rows.map((row, index) => {
    if (index === rest) return 0
    if (row.bill_share != null) return total > 0 ? Number(row.bill_share) / total : 0
    return partOf(money(row.amount), row.method)
  })
  let left = 1 - shares.reduce((sum, share) => sum + share, 0)
  if (left < 0) {
    const last = rows.at(-1)?.method
    if (-left * allBy(last) > 0.011) throw tooMuch()
    left = 0
  }
  // Rows whose bill_share is worked out as "what is left" (the rest row, or the last one a paisa short).
  let closing = -1
  if (rest >= 0) {
    const handed = rows[rest].paid ?? rows[rest].amount
    const full = left * allBy(rows[rest].method)
    if (handed != null && Number(handed) + 0.01 < full) {
      shares[rest] = Math.min(left, partOf(money(handed), rows[rest].method))
      left -= shares[rest]
    } else {
      shares[rest] = left
      left = 0
      closing = rest
    }
  } else if (rows.length && left * allBy(rows.at(-1).method) <= 0.011) {
    shares[rows.length - 1] += left
    left = 0
    closing = rows.length - 1
  }

  const parts = rows.map((row, index) => ({ method: row.method, share: shares[index], row }))
  if (left > 0) parts.push({ method: CREDIT, share: left, row: null })
  const used = parts.filter((part) => part.share > 0)
  const taxes = new Map(used.map((part) => [part, 0]))
  const breakdowns = lines.map((line) => {
    // One method paid it all (or nothing was paid): its rate, on the whole line.
    if (used.length <= 1) {
      const breakdown = line.taxOf(used[0]?.method ?? CREDIT)
      if (used.length) taxes.set(used[0], money(taxes.get(used[0]) + breakdown.tax_amount))
      return breakdown
    }
    const { breakdown, partTax } = mergeLineTax(used, line.taxOf, line.taxable)
    used.forEach((part, i) => taxes.set(part, money(taxes.get(part) + partTax[i])))
    return breakdown
  })
  const line_tax = money(breakdowns.reduce((sum, row) => sum + row.tax_amount, 0))

  const splits = rows.map((row, index) => {
    const tax_amount = taxes.get(parts[index]) || 0
    const asked = row.bill_share != null
      ? money(row.bill_share)
      : index === rest && closing !== rest
        ? money(Number(row.paid ?? row.amount) - tax_amount)
        : money(Number(row.amount || 0) - tax_amount)
    return { row, tax_amount, bill_share: asked }
  })
  if (closing >= 0) {
    splits[closing].bill_share = money(total - splits.reduce((sum, split, i) => sum + (i === closing ? 0 : split.bill_share), 0))
  }

  return {
    breakdowns,
    line_tax,
    splits: splits.map(({ row, tax_amount, bill_share }) => {
      const amount = money(bill_share + tax_amount)
      // A cash row without paid: its amount is what was handed over (older tills send it that way).
      const paid = money(row.paid ?? (row.amount == null ? amount : row.method === "cash" ? Math.max(row.amount, amount) : row.amount))
      // A till that sends both amount and paid has worked out amount itself: it must match.
      if (row.paid != null && row.amount != null && Math.abs(Number(row.amount) - amount) > 0.011) {
        throw new AppError(`${row.method} amount sent ${row.amount}, expected ${amount}`, 400)
      }
      if (row.method !== "cash" && paid > amount + 0.011) throw tooMuch()
      if (paid + 0.011 < amount) throw new AppError(`${row.method} paid is less than its amount ${amount}`, 400)
      return {
        method: row.method,
        bill_share,
        // No surcharge on top any more: the tax is in the lines.
        gst_percent: 0,
        gst_amount: 0,
        tax_amount,
        amount,
        paid,
        change: row.method === "cash" ? money(Math.max(0, paid - amount)) : 0,
        transaction_id: row.transaction_id || null,
      }
    }),
  }
}

/**
 * A refund paid back the way the sale was paid. Each method (and the udhaar left as credit) gets
 * back its own part of what it paid, with its own payment tax:
 *   method refund = method amount × goods share × refunded fraction − already refunded to it
 * fraction is cumulative (everything refunded so far, this refund included), so the paisa lost
 * to rounding on one unit comes back on a later one and a fully refunded order returns exactly
 * what each method paid. goodsShare leaves shipping out (it is not refunded with items).
 */
export function splitRefund({ buckets, refunded = {}, fraction, goodsShare = 1 }) {
  const cumulative = Math.min(1, Math.max(0, Number(fraction) || 0))
  return (buckets || [])
    .map((bucket) => {
      const target = money(Number(bucket.amount) * goodsShare * cumulative)
      const amount = money(Math.max(0, target - Number(refunded[bucket.method] || 0)))
      const percent = Number(bucket.gst_percent || 0)
      const payment_tax_amount = money((amount * percent) / (100 + percent))
      return {
        method: bucket.method,
        bill_share: money(amount - payment_tax_amount),
        payment_tax_percent: percent,
        payment_tax_amount,
        amount,
      }
    })
    .filter((row) => row.amount > 0)
}

export function quoteOrderTotals({
  lines,
  store,
  channel,
  shippingRule,
  couponDiscount = 0,
  orderDiscount = 0,
  taxExempt = false,
}) {
  const gross_amount = money(
    lines.reduce((sum, line) => sum + Number(line.unit_price) * Number(line.quantity), 0)
  )
  const line_discount_amount = money(
    lines.reduce((sum, line) => sum + Number(line.discount_amount || 0), 0)
  )
  const subtotal = money(lines.reduce((sum, line) => sum + Number(line.subtotal), 0))
  const line_tax = taxExempt
    ? 0
    : money(lines.reduce((sum, line) => sum + Number(line.tax_amount || 0), 0))
  const goods = money(Math.max(0, subtotal - orderDiscount - couponDiscount))
  const shipping_fee = quoteShipping(channel, shippingRule, goods)

  const product_tax_amount = taxExempt
    ? 0
    : money(lines.reduce((sum, line) => sum + Number(line.product_tax_amount || 0), 0))
  const category_tax_amount = taxExempt
    ? 0
    : money(lines.reduce((sum, line) => sum + Number(line.category_tax_amount || 0), 0))
  const sales_tax_amount = taxExempt
    ? 0
    : money(lines.reduce((sum, line) => sum + Number(line.sales_tax_amount || 0), 0))

  const tax_amount = line_tax
  const fbr_tax_amount = !taxExempt && store.fbr_invoice_enabled ? tax_amount : 0
  const total_amount = money(goods + line_tax + shipping_fee)
  const cost_total = money(lines.reduce((sum, line) => sum + Number(line.cost_price) * Number(line.quantity), 0))

  return {
    gross_amount,
    line_discount_amount,
    subtotal,
    discount_amount: money(orderDiscount),
    coupon_discount_amount: money(couponDiscount),
    shipping_fee,
    tax_amount,
    line_tax,
    product_tax_amount,
    category_tax_amount,
    sales_tax_amount,
    // The old payment surcharge: none is charged any more.
    payment_gst_amount: 0,
    payment_gst_splits: [],
    fbr_invoice_enabled: Boolean(store.fbr_invoice_enabled),
    fbr_tax_amount,
    sales_tax_rate:
      store.sales_tax_rate == null ? null : Number(store.sales_tax_rate),
    total_amount,
    cost_total,
  }
}

export async function loadPricingContext(storeId, { locationId, now } = {}) {
  const [offers, shippingRule] = await Promise.all([
    Offer.findAll({
      where: { store_id: storeId },
      include: [
        { model: OfferTarget },
        { model: OfferLocation, as: "offerLocations", attributes: ["location_id"] },
      ],
    }),
    getShipping(storeId),
  ])
  return {
    offers: offers.filter((offer) => offerIsLive(offer, { locationId, now })),
    shippingRule,
  }
}

export async function loadBulkTiers(storeId, productIds) {
  if (!productIds.length) return []
  return ProductBulkTier.findAll({
    where: { store_id: storeId, product_id: { [Op.in]: productIds } },
  })
}
