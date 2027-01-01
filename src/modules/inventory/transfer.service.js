import { Op } from "sequelize"
import { sequelize, wholeTransaction } from "../../db/sequelize.js"
import { StockTransfer } from "./stockTransfer.model.js"
import { StockTransferItem } from "./stockTransferItem.model.js"
import { ProductStock } from "../catalog/productStock.model.js"
import { StockLot } from "../catalog/stockLot.model.js"
import { getProduct, getProductByNumber } from "../catalog/product.service.js"
import { applyStockDelta, loadLocation, unitQtyProblem } from "../catalog/productStock.service.js"
import { getStoreForManager } from "../stores/store.service.js"
import { AppError } from "../../shared/errors/AppError.js"
import { ConflictError } from "../../shared/errors/ConflictError.js"
import { ForbiddenError } from "../../shared/errors/ForbiddenError.js"
import { NotFoundError } from "../../shared/errors/NotFoundError.js"
import { Product } from "../catalog/product.model.js"
import { moveSplit, packSizeOf, splitStock } from "../../shared/utils/packSplit.util.js"
import { nextStockTransferNumber } from "../../shared/utils/counter.util.js"
import { keepForRestore } from "../trash/trashContext.js"

/*
 * A stock transfer is one shipment from one location to one or more destinations, each getting its
 * own products and qty (one stock_transfer_items row per product per destination). The source gives
 * up the qty the moment the transfer is created (it is on the way, no longer on its shelf); the
 * destination gets what arrived when it receives its part. A line that is cancelled (or a transfer
 * that is deleted / changed before it arrives) puts its qty back into the source's lots. The transfer
 * is on_the_way until every line is received or cancelled.
 *
 * Lines of transfers made before this (stock_out_at null) still take the stock off the source only
 * when they are received.
 */

const OPEN = ["pending", "on_the_way"]
const itemsInclude = { model: StockTransferItem, as: "items" }
const num = (value) => (value == null ? null : Number(value))

/** The lots of a line as an array. */
const lineLots = (item) => (Array.isArray(item.lots) ? item.lots : typeof item.lots === "string" ? JSON.parse(item.lots || "[]") : [])

/** What the transfer's note says about a line that arrived short (null = it arrived in full). */
function shortNote(itemNumber, qty, received, lossNote) {
  const short = Number((qty - received).toFixed(4))
  return short > 0 ? `Line ${itemNumber}: received ${received} of ${qty} (${short} short${lossNote ? `: ${lossNote}` : ""})` : null
}

/** How much of what arrived is loose units (null = not a pack product, or not known). */
function arrivedLoose(product, qty, received, sentLoose) {
  const size = packSizeOf(product)
  if (!size || sentLoose == null) return null
  const packs = Math.min(Math.round((qty - sentLoose) / size), Math.floor(received / size))
  return Number((received - packs * size).toFixed(4))
}

/** The lots a line left from, the first one carrying how much of the line was loose (null = not a pack product). */
function sentLots(out) {
  const lots = (out.lots || []).map((lot) => ({ ...lot, qty: Math.abs(lot.qty) }))
  if (lots.length && out.loose_moved != null) lots[0].loose_units = Math.max(0, -out.loose_moved)
  return lots
}

/** The transfer with its lines grouped by destination (plus the old single-line fields). */
export function publicTransfer(row) {
  const json = row.toJSON ? row.toJSON() : row
  const items = [...(json.items || [])].sort((a, b) => a.item_number - b.item_number)
  const destinations = []
  for (const item of items) {
    let dest = destinations.find((d) => d.to_location_id === item.to_location_id)
    if (!dest) {
      dest = { to_location_id: item.to_location_id, status: null, products: [] }
      destinations.push(dest)
    }
    dest.products.push({
      item_number: item.item_number,
      product_id: item.product_id,
      qty: num(item.qty),
      received_qty: num(item.received_qty),
      loss_reason_note: item.loss_reason_note || "",
      status: item.status,
      received_at: item.received_at,
      received_by: item.received_by,
      // The lots it left from (and arrived as), once received: [{ lot_id, lot_number, qty, expiry_date }].
      lots: lineLots(item).map(({ loose_units, ...lot }) => lot),
    })
  }
  for (const dest of destinations) dest.status = groupStatus(dest.products)
  const single = items.length === 1 ? items[0] : null
  return {
    id: json.id,
    store_id: json.store_id,
    transfer_number: json.transfer_number,
    from_location_id: json.from_location_id,
    status: json.status,
    note: json.note,
    created_by: json.created_by,
    created_at: json.created_at,
    updated_at: json.updated_at,
    destinations,
    // A transfer with one product to one place still reads as before.
    to_location_id: single?.to_location_id ?? null,
    product_id: single?.product_id ?? null,
    qty: single ? num(single.qty) : null,
    received_qty: single ? num(single.received_qty) : null,
  }
}

/** on_the_way while any line is; else completed if any arrived, else cancelled. */
function groupStatus(lines) {
  if (lines.some((line) => OPEN.includes(line.status))) return "on_the_way"
  return lines.some((line) => line.status === "completed") ? "completed" : "cancelled"
}

async function refreshStatus(row, transaction) {
  const items = await StockTransferItem.findAll({ where: { transfer_id: row.id }, transaction })
  const status = groupStatus(items)
  if (status !== row.status) await row.update({ status }, { transaction })
}

export async function listTransfers(storeId, { locationId } = {}) {
  const where = { store_id: storeId }
  if (locationId) {
    // From this location, or with a line going to it.
    const incoming = await StockTransferItem.findAll({
      where: { store_id: storeId, to_location_id: locationId },
      attributes: ["transfer_id"],
    })
    where[Op.or] = [{ from_location_id: locationId }, { id: [...new Set(incoming.map((row) => row.transfer_id))] }]
  }
  const rows = await StockTransfer.findAll({ where, include: [itemsInclude], order: [["created_at", "DESC"]] })
  return rows.map(publicTransfer)
}

async function getTransfer(storeId, id, transaction) {
  const row = await StockTransfer.findOne({ where: { id, store_id: storeId }, include: [itemsInclude], transaction })
  if (!row) throw new NotFoundError("Transfer not found")
  return row
}

export async function getTransferView(storeId, id) {
  return publicTransfer(await getTransfer(storeId, id))
}

/**
 * The product a line moves: product_id (number or UUID), and for a product with variants the
 * variant_id (its number inside the product, or UUID) — the variant is what is stocked.
 */
async function productOf(storeId, ref, variantRef = null, { deleted = false } = {}) {
  if (deleted) {
    // Stock already on the way still arrives after its product was deleted.
    const where = { store_id: storeId, parent_product_id: null, ...(/^\d+$/.test(String(ref)) ? { product_number: Number(ref) } : { id: ref }) }
    const gone = await Product.findOne({ where: { ...where, deleted_at: { [Op.ne]: null } } })
    if (gone) {
      if (!variantRef) return gone
      const variantWhere = /^\d+$/.test(String(variantRef)) ? { variant_number: Number(variantRef) } : { id: variantRef }
      const variant = await Product.findOne({ where: { parent_product_id: gone.id, ...variantWhere } })
      if (variant) return variant
    }
  }
  const product = /^\d+$/.test(String(ref)) ? await getProductByNumber(storeId, Number(ref)) : await getProduct(storeId, ref)
  if (!variantRef) {
    if (product.has_variants) throw new AppError(`${product.title} has variants: send variant_id`, 400)
    return product
  }
  if (!product.has_variants) throw new AppError(`${product.title} has no variants: leave variant_id out`, 400)
  const variant = (product.variants || []).find(
    (row) => String(row.variant_number) === String(variantRef) || row.id === variantRef
  )
  if (!variant) throw new NotFoundError(`Variant ${variantRef} of ${product.title} not found`)
  return { ...variant.toJSON(), title: variant.title }
}

async function available(locationId, productId, transaction) {
  const stock = await ProductStock.findOne({ where: { location_id: locationId, product_id: productId }, transaction })
  return Number(stock?.qty || 0)
}

/** The loose units of a pack product at a location; null when they cannot simply be added to (none left, oversold). */
async function looseAt(locationId, productId, transaction) {
  const stock = await ProductStock.findOne({ where: { location_id: locationId, product_id: productId }, include: [{ model: Product }], transaction })
  if (!stock) return 0
  const split = splitStock(stock.Product, stock.qty, stock.loose_qty)
  return split && split.loose >= 0 && split.packs >= 0 ? split.loose : null
}

/** Qty per product that the open lines of this transfer already took off `fromId` (it can be used again). */
function heldBy(row, fromId) {
  const held = new Map()
  if (!row || row.from_location_id !== fromId) return held
  for (const item of row.items || []) {
    if (!OPEN.includes(item.status) || !item.stock_out_at) continue
    held.set(item.product_id, (held.get(item.product_id) || 0) + Number(item.qty))
  }
  return held
}

/** The line's qty leaves the source now (FEFO lots); the lots it left from are kept on the line. */
async function takeFromSource(ctx, line, transaction) {
  const qty = Number(line.qty)
  const out = await applyStockDelta(
    {
      storeId: ctx.storeId,
      storeIdInt: ctx.store.store_id_int,
      location: ctx.from,
      productId: line.product_id,
      delta: -qty,
      movement_type: "transfer_out",
      reason: "transfer",
      reason_note: [`Transfer ${ctx.row.transfer_number}: sent`, ctx.row.note].filter(Boolean).join(" — "),
      staff_id: ctx.actor?.id || null,
    },
    { transaction }
  )
  const lots = sentLots(out)
  await line.update({ lots: lots.length ? lots : null, stock_out_at: new Date() }, { transaction })
}

/** A line that took its qty off the source gives it back, into the lots it left from. */
async function returnToSource(ctx, line, why, transaction) {
  if (!line.stock_out_at) return
  const qty = Number(line.qty)
  await applyStockDelta(
    {
      storeId: ctx.storeId,
      storeIdInt: ctx.store.store_id_int,
      location: ctx.from,
      productId: line.product_id,
      delta: qty,
      movement_type: "transfer_in",
      reason: "transfer",
      reason_note: `Transfer ${ctx.row.transfer_number}: ${why}, stock back at the source`,
      staff_id: ctx.actor?.id || null,
      // Packs come back as packs, loose units as loose units.
      loose_delta: lineLots(line)[0]?.loose_units,
      return_lots: lineLots(line).map((lot) => ({ lot_id: lot.lot_id, qty: lot.qty, expiry_date: lot.expiry_date || null })),
    },
    { transaction }
  )
  await line.update({ stock_out_at: null }, { transaction })
}

async function sourceContext(storeId, row, actor, fromId = row.from_location_id) {
  return { storeId, store: await getStoreForManager(storeId), from: await loadLocation(storeId, fromId), row, actor }
}

/**
 * Creates one transfer: from one location to every destination with its own products and qty.
 * The source must hold, per product, the qty of every destination together.
 */
export async function createTransfer(storeId, fields, actor) {
  const store = await getStoreForManager(storeId)
  const from = await loadLocation(storeId, fields.from_location_id)
  const lines = await buildLines(storeId, from, fields.destinations)

  const id = await sequelize.transaction(async (transaction) => {
    const row = await StockTransfer.create(
      {
        store_id: storeId,
        transfer_number: await nextStockTransferNumber(storeId, transaction),
        from_location_id: from.id,
        note: fields.note,
        // Sent from the source; stock moves when each destination receives its part.
        status: "on_the_way",
        created_by: actor.id,
      },
      { transaction }
    )
    const created = await StockTransferItem.bulkCreate(lineRows(storeId, row.id, lines), { transaction })
    // The stock leaves the source now: on the way, it is no longer on the source's shelf.
    const ctx = { storeId, store, from, row, actor }
    for (const line of created) await takeFromSource(ctx, line, transaction)
    return row.id
  })
  return getTransferView(storeId, id)
}

function lineRows(storeId, transferId, lines) {
  return lines.map((line, index) => ({
    store_id: storeId,
    transfer_id: transferId,
    item_number: index + 1,
    to_location_id: line.to_location_id,
    product_id: line.product_id,
    qty: line.qty,
    status: "on_the_way",
  }))
}

/**
 * The lines of a transfer from `from` (one per product per destination) after checking the source
 * holds, per product, the qty of every destination together.
 */
async function buildLines(storeId, from, destinations, held = new Map()) {
  const lines = []
  const totalByProduct = new Map()
  for (const dest of destinations) {
    const to = await loadLocation(storeId, dest.to_location_id)
    if (to.id === from.id) throw new ConflictError("A destination cannot be the location the stock leaves from")
    for (const row of dest.products) {
      const product = await productOf(storeId, row.product_id, row.variant_id)
      const wrongQty = await unitQtyProblem(product, row.qty)
      if (wrongQty) throw new AppError(wrongQty, 400)
      const existing = lines.find((line) => line.to_location_id === to.id && line.product_id === product.id)
      if (existing) existing.qty += row.qty
      else lines.push({ to_location_id: to.id, product_id: product.id, title: product.title, qty: row.qty })
      totalByProduct.set(product.id, (totalByProduct.get(product.id) || 0) + row.qty)
    }
  }
  // Reject up front instead of letting an impossible transfer sit on the way.
  for (const [productId, qty] of totalByProduct) {
    const have = Number(((await available(from.id, productId)) + (held.get(productId) || 0)).toFixed(4))
    if (qty > have) {
      const title = lines.find((line) => line.product_id === productId)?.title || "a product"
      throw new ConflictError(`Only ${have} of ${title} available at the source location (${qty} sent)`)
    }
  }
  return lines
}

/** No stock has moved yet: nothing of it was received (every line on the way or cancelled). */
function assertNothingReceived(row, action) {
  if ((row.items || []).some((item) => item.status === "completed")) {
    throw new ConflictError(`Part of transfer ${row.transfer_number} has been received, so its stock has moved: it cannot be ${action}`)
  }
}

/**
 * One row of PATCH /stock-transfers/bulk — the same fields as create: from_location_id, note,
 * destinations. destinations replace every product on the way (as if the transfer were sent again);
 * left out, the products stay and only the source / note change. Only a transfer nothing of which
 * has been received can change (its stock has not moved yet).
 */
export async function replaceTransfer(storeId, id, fields) {
  await getStoreForManager(storeId)
  const row = await getTransfer(storeId, id)
  assertNothingReceived(row, "changed")
  const open = (row.items || []).filter((item) => OPEN.includes(item.status))
  if (!open.length && !fields.destinations) throw new ConflictError("A cancelled transfer can only change by sending its destinations again")
  const from = fields.from_location_id ? await loadLocation(storeId, fields.from_location_id) : await loadLocation(storeId, row.from_location_id)

  // What this transfer already took off the source comes back first, so it counts as available.
  const held = heldBy(row, from.id)
  let lines = null
  if (fields.destinations) {
    lines = await buildLines(storeId, from, fields.destinations, held)
  } else if (from.id !== row.from_location_id) {
    // Same products from another source: it must not be one of the destinations, and must hold them.
    if (open.some((item) => item.to_location_id === from.id)) {
      throw new ConflictError("A destination cannot be the location the stock leaves from")
    }
    const destinations = []
    for (const item of open) {
      let dest = destinations.find((d) => d.to_location_id === item.to_location_id)
      if (!dest) destinations.push((dest = { to_location_id: item.to_location_id, products: [] }))
      dest.products.push({ product_id: item.product_id, qty: Number(item.qty) })
    }
    lines = await buildLines(storeId, from, destinations, held)
  }

  await sequelize.transaction(async (transaction) => {
    if (lines) {
      // Nothing arrived yet: the old lines give their stock back to the old source, then the new
      // lines take theirs off the (new) source.
      const oldCtx = await sourceContext(storeId, row, null)
      for (const item of open) await returnToSource(oldCtx, item, "changed", transaction)
      await StockTransferItem.destroy({ where: { transfer_id: row.id }, transaction })
      const created = await StockTransferItem.bulkCreate(lineRows(storeId, row.id, lines), { transaction })
      const newCtx = { ...oldCtx, from }
      for (const line of created) await takeFromSource(newCtx, line, transaction)
    }
    await row.update(
      {
        from_location_id: from.id,
        ...(fields.note !== undefined ? { note: fields.note } : {}),
        ...(lines ? { status: "on_the_way" } : {}),
      },
      { transaction }
    )
  })
  return getTransferView(storeId, id)
}

/**
 * DELETE /stock-transfers/:id — soft delete: the transfer leaves every list and the POS; its rows
 * stay. Only one nothing of which has been received (its stock has not moved).
 */
export async function deleteTransfer(storeId, id) {
  const row = await getTransfer(storeId, id)
  assertNothingReceived(row, "deleted")
  const view = publicTransfer(row)
  // What is still on the way goes back to the source.
  const ctx = await sourceContext(storeId, row, null)
  // The lines a restore takes off the source again.
  keepForRestore({ sent: (row.items || []).filter((item) => OPEN.includes(item.status) && item.stock_out_at).map((item) => item.id) })
  await sequelize.transaction(async (transaction) => {
    for (const item of row.items || []) {
      if (OPEN.includes(item.status)) await returnToSource(ctx, item, "deleted", transaction)
    }
    await row.destroy({ transaction })
  })
  const deleted = await StockTransfer.findOne({ where: { id: row.id }, paranoid: false, attributes: ["deleted_at"] })
  return { view, deleted_at: deleted?.deleted_at || new Date() }
}

/** What a deleted transfer takes off its source again when it is restored: [{ line, title, qty, have }]. */
export async function restoreNeeds(row, saved, transaction) {
  // Deleted before the lines were kept: every line still on the way.
  const ids = Array.isArray(saved.sent) ? new Set(saved.sent) : null
  const items = await StockTransferItem.findAll({ where: { transfer_id: row.id }, order: [["item_number", "ASC"]], transaction })
  const needs = []
  for (const line of items.filter((item) => (ids ? ids.has(item.id) : OPEN.includes(item.status)))) {
    const product = await Product.findByPk(line.product_id, { transaction })
    needs.push({ line, title: product?.title || "A product", gone: !product || Boolean(product.deleted_at), qty: Number(line.qty), have: await available(row.from_location_id, line.product_id, transaction) })
  }
  return needs
}

/** Recently Deleted: a deleted transfer is on the way again, so its stock leaves the source again. */
export async function restoreTransfer(row, needs, actor, transaction) {
  row.setDataValue("deleted_at", null)
  await row.save({ transaction })
  const ctx = await sourceContext(row.store_id, row, actor)
  for (const { line } of needs) await takeFromSource(ctx, line, transaction)
}

/** The lines a request acts on: a destination's (or all), optionally only some products. */
async function pickLines(storeId, row, { to_location_id, products }, actor) {
  let lines = (row.items || []).filter((item) => OPEN.includes(item.status))
  let toId = null
  if (to_location_id) toId = (await loadLocation(storeId, to_location_id)).id
  else if (actor && actor.role !== "store_admin" && actor.location_id) toId = actor.location_id
  if (actor && actor.role !== "store_admin" && toId && toId !== actor.location_id) {
    throw new ForbiddenError("You can only receive or change the stock coming to your own location")
  }
  if (toId) lines = lines.filter((item) => item.to_location_id === toId)
  if (products?.length) {
    const wanted = []
    for (const entry of products) {
      const product = await productOf(storeId, entry.product_id, entry.variant_id, { deleted: true })
      const line = lines.find((item) => item.product_id === product.id)
      if (!line) throw new NotFoundError(`${product.title} is not on the way${toId ? " to this location" : ""}`)
      wanted.push({ line, entry })
    }
    return wanted
  }
  return lines.map((line) => ({ line, entry: null }))
}

export async function completeTransfer(storeId, id, actor) {
  return receiveTransfer(storeId, id, actor, {})
}

/**
 * A destination receives its part. received_qty per product = what actually arrived (default: all
 * of it); the source gives up the full qty that left, so a shortfall shows as the difference and is
 * noted on the transfer.
 */
export async function receiveTransfer(storeId, id, actor, { to_location_id, products, received_qty, loss_reason_note, note } = {}) {
  const store = await getStoreForManager(storeId)
  const row = await getTransfer(storeId, id)
  const picked = await pickLines(storeId, row, { to_location_id, products }, actor)
  if (!picked.length) throw new ConflictError("Nothing on the way to receive")
  if (received_qty !== undefined && !products && picked.length > 1) {
    throw new AppError("This transfer has several products: send products [{ product_id, received_qty }]", 400)
  }
  const from = await loadLocation(storeId, row.from_location_id)
  const shortNotes = []

  await sequelize.transaction(async (transaction) => {
    for (const { line, entry } of picked) {
      const qty = Number(line.qty)
      const received = entry ? entry.received_qty : received_qty === undefined ? qty : Number(received_qty)
      if (Number.isNaN(received) || received < 0 || received > qty) {
        throw new AppError(`received_qty must be between 0 and ${qty}`, 400)
      }
      if (received !== qty) {
        const product = await Product.findByPk(line.product_id, { transaction })
        const wrongQty = await unitQtyProblem(product, received, { transaction })
        if (wrongQty) throw new AppError(wrongQty, 400)
      }
      // A line of an older transfer takes its qty off the source now; a newer one already did.
      const alreadyOut = Boolean(line.stock_out_at)
      if (!alreadyOut && (await available(from.id, line.product_id, transaction)) < qty) {
        throw new ConflictError("Insufficient stock at source location")
      }
      const to = await loadLocation(storeId, line.to_location_id)
      const short = Number((qty - received).toFixed(4))
      // Why it fell short: the line's own note, or the one for a transfer with a single product.
      const lossNote = short > 0 ? (entry ? entry.loss_reason_note : loss_reason_note) || null : null
      const lineNote = shortNote(line.item_number, qty, received, lossNote)
      if (lineNote) shortNotes.push(lineNote)
      const movementNote = [row.note, note, lineNote].filter(Boolean).join(" — ") || null
      // It leaves the source from the lots that expire first (FEFO)…
      const out = alreadyOut
        ? lineLots(line)
        : sentLots(await applyStockDelta(
        {
          storeId,
          storeIdInt: store.store_id_int,
          location: from,
          productId: line.product_id,
          delta: -qty,
          movement_type: "transfer_out",
          reason: "transfer",
          reason_note: movementNote,
          staff_id: actor.id,
        },
        { transaction }
      ))
      // …and arrives as lots with the same expiry dates (a shortfall comes off the last lots).
      const left = out
      // It arrives as it left: as many sealed packs as were sent (and fit in what arrived), the rest loose.
      const looseToArrive = arrivedLoose(await Product.findByPk(line.product_id, { transaction }), qty, received, left[0]?.loose_units)
      let toArrive = received
      const parts = []
      for (const lot of left) {
        if (toArrive <= 0) break
        const part = Math.min(lot.qty, toArrive)
        parts.push({ qty: part, expiry_date: lot.expiry_date, supplier_id: lot.supplier_id || null })
        toArrive = Number((toArrive - part).toFixed(4))
      }
      if (toArrive > 0) parts.push({ qty: toArrive, expiry_date: undefined })
      // The split is the location's, not a lot's: each lot adds its units and the last one sets the loose units.
      const lastPart = parts[parts.length - 1]
      const looseBefore = looseToArrive == null ? null : await looseAt(to.id, line.product_id, transaction)
      for (const part of parts) {
        await applyStockDelta(
          {
            storeId,
            storeIdInt: store.store_id_int,
            location: to,
            productId: line.product_id,
            delta: part.qty,
            ...(part === lastPart && looseBefore != null ? { loose_target: looseBefore + looseToArrive } : {}),
            movement_type: "transfer_in",
            reason: "transfer",
            reason_note: movementNote,
            staff_id: actor.id,
            ...(part.expiry_date !== undefined ? { expiry_date: part.expiry_date } : {}),
            // It arrives as a lot of the same supplier.
            lot_supplier_id: part.supplier_id || null,
          },
          { transaction }
        )
      }
      await line.update(
        { status: "completed", received_qty: received, loss_reason_note: lossNote, received_at: new Date(), received_by: actor.id, lots: left.length ? left : null },
        { transaction }
      )
    }
    const extra = [note, ...shortNotes].filter(Boolean)
    if (extra.length) await row.update({ note: [row.note, ...extra].filter(Boolean).join(" — ") }, { transaction })
    await refreshStatus(row, transaction)
  })
  return getTransferView(storeId, id)
}

/** Cancel what is still on the way: the whole transfer, one destination, or some products. */
export async function cancelTransfer(storeId, id, { to_location_id, products } = {}, actor = null) {
  await getStoreForManager(storeId)
  const row = await getTransfer(storeId, id)
  const picked = await pickLines(storeId, row, { to_location_id, products }, actor?.role === "store_admin" ? null : actor)
  if (!picked.length) throw new ConflictError("Only stock still on the way can be cancelled")
  const ctx = await sourceContext(storeId, row, actor)
  await sequelize.transaction(async (transaction) => {
    for (const { line } of picked) {
      // It never arrived: the qty goes back into the source's lots.
      await returnToSource(ctx, line, "cancelled", transaction)
      await line.update({ status: "cancelled" }, { transaction })
    }
    await refreshStatus(row, transaction)
  })
  return getTransferView(storeId, id)
}

/** A received line is on the way again: what arrived leaves the destination, out of the lots it came in as. */
async function takeBack(ctx, line, transaction) {
  const received = Number(line.received_qty ?? line.qty)
  const to = await loadLocation(ctx.storeId, line.to_location_id)
  const product = await Product.findByPk(line.product_id, { transaction, paranoid: false })
  const stock = await ProductStock.findOne({ where: { location_id: to.id, product_id: line.product_id }, transaction, lock: transaction.LOCK.UPDATE })
  const have = Number(stock?.qty || 0)
  if (received > have) {
    throw new ConflictError(`${product?.title || "A product"}: ${received} arrived at ${to.name} but only ${have} is left there, so it cannot be taken back`)
  }
  // The lots it arrived in (same expiry date and supplier), the newest first; the rest wherever there is some.
  const parts = []
  let left = received
  const taken = new Map()
  let toMatch = received
  for (const sent of lineLots(line)) {
    let part = Math.min(Number(sent.qty), toMatch)
    toMatch = Number((toMatch - part).toFixed(4))
    if (part <= 0) continue
    const lots = await StockLot.findAll({
      where: { location_id: to.id, product_id: line.product_id, deleted_at: null, expiry_date: sent.expiry_date || null, supplier_id: sent.supplier_id || null, qty: { [Op.gt]: 0 } },
      order: [["received_at", "DESC"]],
      transaction,
      lock: transaction.LOCK.UPDATE,
    })
    for (const lot of lots) {
      const qty = Number(Math.min(part, Number(lot.qty) - (taken.get(lot.id) || 0)).toFixed(4))
      if (qty <= 0) continue
      taken.set(lot.id, (taken.get(lot.id) || 0) + qty)
      parts.push({ lot_id: lot.id, qty })
      part = Number((part - qty).toFixed(4))
      left = Number((left - qty).toFixed(4))
      if (part <= 0) break
    }
  }
  if (left > 0) parts.push({ qty: left })
  // It leaves as it arrived: its packs as packs, its loose units as loose units (set with the last lot).
  const loose = arrivedLoose(product, Number(line.qty), received, lineLots(line)[0]?.loose_units)
  const after = loose == null ? null : moveSplit(product, { qty: have, looseQty: stock?.loose_qty, delta: -received, looseDelta: -loose }).loose_qty
  for (const part of parts) {
    await applyStockDelta(
      {
        storeId: ctx.storeId,
        storeIdInt: ctx.store.store_id_int,
        location: to,
        productId: line.product_id,
        delta: -part.qty,
        ...(part.lot_id ? { lot_id: part.lot_id } : {}),
        ...(after != null && part === parts[parts.length - 1] ? { loose_target: after } : {}),
        movement_type: "transfer_out",
        reason: "transfer",
        reason_note: `Transfer ${ctx.row.transfer_number}: receiving undone, stock taken back`,
        staff_id: ctx.actor?.id || null,
      },
      { transaction }
    )
  }
  // The transfer's note no longer says that it arrived short.
  const said = shortNote(line.item_number, Number(line.qty), received, line.loss_reason_note)
  if (said && ctx.row.note) {
    const note = ctx.row.note === said ? null : ctx.row.note.replace(` — ${said}`, "").replace(`${said} — `, "")
    await ctx.row.update({ note }, { transaction })
  }
  await line.update(
    { status: "on_the_way", received_qty: null, loss_reason_note: null, received_at: null, received_by: null, stock_out_at: line.stock_out_at || new Date() },
    { transaction }
  )
}

/**
 * The status of a transfer that is already completed or cancelled, changed after all (someone pressed the
 * wrong one): what was done is undone first, and all of it is saved or none.
 *   completed -> on_the_way   what arrived leaves the destination again
 *   completed -> cancelled    …and goes back to the source
 *   cancelled -> on_the_way   the same products leave the source again (store admin)
 *   cancelled -> completed    …and arrive in full
 * A manager changes only what came to their own location.
 */
export async function reopenTransfer(storeId, id, status, scope, actor) {
  return wholeTransaction(async (transaction) => {
    // Two requests at once: the second one waits, and then sees what the first one did.
    await StockTransfer.findOne({ where: { id, store_id: storeId }, transaction, lock: transaction.LOCK.UPDATE })
    const row = await getTransfer(storeId, id, transaction)
    const isAdmin = actor.role === "store_admin"
    const toId = isAdmin ? (scope.to_location_id ? (await loadLocation(storeId, scope.to_location_id)).id : null) : actor.location_id
    const lines = (row.items || []).filter((item) => isAdmin && !toId ? true : item.to_location_id === toId)
    if (!lines.length) throw new ForbiddenError("You can only receive or change the stock coming to your own location")
    const now = groupStatus(lines)
    if (now === status) throw new ConflictError(`Transfer ${row.transfer_number} is already ${status.replaceAll("_", " ")}`)

    const ctx = await sourceContext(storeId, row, actor)
    if (now === "completed") {
      for (const line of lines) if (line.status === "completed") await takeBack(ctx, line, transaction)
    } else if (now === "cancelled") {
      if (!isAdmin) throw new ForbiddenError("Only the store admin can send a cancelled transfer again")
      for (const line of lines) {
        const have = await available(ctx.from.id, line.product_id, transaction)
        if (Number(line.qty) > have) {
          const product = await Product.findByPk(line.product_id, { transaction, paranoid: false })
          throw new ConflictError(`Only ${have} of ${product?.title || "a product"} available at ${ctx.from.name} (${Number(line.qty)} sent)`)
        }
        await takeFromSource(ctx, line, transaction)
        await line.update({ status: "on_the_way" }, { transaction })
      }
    }
    await refreshStatus(row, transaction)
    if (status === "completed") return receiveTransfer(storeId, id, actor, scope)
    if (status === "cancelled") return cancelTransfer(storeId, id, scope, actor)
    return getTransferView(storeId, id)
  })
}

/**
 * Change what is still on the way: the note, a line's qty (products [{ product_id, to_location_id?, qty }]),
 * or — for a transfer with one product — qty / to_location_id as before.
 */
export async function updateTransfer(storeId, id, fields) {
  const row = await getTransfer(storeId, id)
  const open = (row.items || []).filter((item) => OPEN.includes(item.status))
  if (!open.length) throw new ConflictError("Only a transfer on the way can be changed")
  const changes = []

  if (Array.isArray(fields.products)) {
    for (const entry of fields.products) {
      const product = await productOf(storeId, entry.product_id ?? entry.productId)
      let lines = open.filter((item) => item.product_id === product.id)
      const toRef = entry.to_location_id ?? entry.toLocationId
      if (toRef) {
        const to = await loadLocation(storeId, toRef)
        lines = lines.filter((item) => item.to_location_id === to.id)
      }
      if (lines.length !== 1) {
        throw new AppError(`${product.title}: name its to_location_id (it goes to ${lines.length || "no"} open destinations)`, 400)
      }
      const qty = Number(entry.qty)
      if (Number.isNaN(qty) || qty <= 0) throw new AppError("qty must be a number > 0", 400)
      changes.push({ line: lines[0], patch: { qty } })
    }
  } else if (fields.qty !== undefined || fields.to_location_id !== undefined) {
    if (open.length !== 1) {
      throw new AppError("This transfer has several products: send products [{ product_id, to_location_id, qty }]", 400)
    }
    const patch = {}
    if (fields.qty !== undefined) {
      const qty = Number(fields.qty)
      if (Number.isNaN(qty) || qty <= 0) throw new AppError("qty must be a number > 0", 400)
      patch.qty = qty
    }
    if (fields.to_location_id !== undefined) {
      const to = await loadLocation(storeId, fields.to_location_id)
      if (to.id === row.from_location_id) throw new ConflictError("A destination cannot be the location the stock leaves from")
      patch.to_location_id = to.id
    }
    changes.push({ line: open[0], patch })
  }

  // The source must still hold every product's open qty after the change (what this transfer
  // already took off it counts as available).
  const held = heldBy(row, row.from_location_id)
  const totals = new Map()
  for (const item of open) {
    const change = changes.find((c) => c.line.id === item.id)
    totals.set(item.product_id, (totals.get(item.product_id) || 0) + Number(change?.patch.qty ?? item.qty))
  }
  for (const [productId, qty] of totals) {
    const have = Number(((await available(row.from_location_id, productId)) + (held.get(productId) || 0)).toFixed(4))
    if (qty > have) throw new ConflictError(`Only ${have} available at the source location`)
  }

  const note = fields.note === undefined ? undefined : fields.note == null ? null : String(fields.note).trim()
  if (!changes.length && note === undefined) throw new AppError("Send products, qty, to_location_id or note", 400)
  const ctx = await sourceContext(storeId, row, null)
  await sequelize.transaction(async (transaction) => {
    for (const { line, patch } of changes) {
      const qtyChanged = patch.qty !== undefined && Number(patch.qty) !== Number(line.qty)
      if (qtyChanged && line.stock_out_at) {
        // The old qty goes back to the source, the new qty leaves it.
        await returnToSource(ctx, line, "qty changed", transaction)
        await line.update(patch, { transaction })
        await takeFromSource(ctx, line, transaction)
      } else {
        await line.update(patch, { transaction })
      }
    }
    if (note !== undefined) await row.update({ note }, { transaction })
  })
  return getTransferView(storeId, id)
}
