import { Op } from "sequelize"
import { copyVisibility } from "../../db/channelVisibility.js"
import { sequelize } from "../../db/sequelize.js"
import { publish } from "../../realtime/publish.js"
import { ProductStock } from "./productStock.model.js"
import { Product } from "./product.model.js"
import { Location } from "../locations/location.model.js"
import { Store } from "../stores/store.model.js"
import { StockMovement } from "../inventory/stockMovement.model.js"
import { StockLot } from "./stockLot.model.js"
import { getProduct, publicStock } from "./product.service.js"
import { nextStockMovementNumber } from "../../shared/utils/counter.util.js"
import { coverShortage, findLot, lotSource, moveLots, setLotExpiry, soonestExpiry } from "./stockLots.service.js"
import { moveSplit, splitStock, stockInUnits } from "../../shared/utils/packSplit.util.js"
import { fitsUnit, wholeQtyMessage } from "../../shared/utils/stockUnit.util.js"
import { AppError } from "../../shared/errors/AppError.js"
import { ForbiddenError } from "../../shared/errors/ForbiddenError.js"
import { NotFoundError } from "../../shared/errors/NotFoundError.js"

// Only the store admin may pick a branch; managers and cashiers are pinned to their own.
function resolveLocationId(actor, requested) {
  if (actor.role === "store_admin") return requested || actor.location_id || null
  return actor.location_id || null
}

async function loadLocation(storeId, locationId) {
  if (!locationId) throw new AppError("location_id is required", 400)
  // The location's UUID, or its number (1, 2, 3...) as the POS sends it.
  const where = /^\d+$/.test(String(locationId))
    ? { location_id_int: Number(locationId), store_id: storeId }
    : { id: locationId, store_id: storeId }
  const location = await Location.findOne({ where })
  if (!location) throw new NotFoundError("Location not found")
  return location
}

export async function listStocks(actor, query = {}) {
  const locationId = resolveLocationId(
    actor,
    query.locationId || query.location_id
  )
  const where = { store_id: actor.store_id, deleted_at: null }
  if (locationId) where.location_id = locationId

  const rows = await ProductStock.findAll({
    where,
    // A deleted variant's stock is left out (it stays in the database).
    include: [{ model: Product, where: { deleted_at: null } }],
    order: [["updated_at", "DESC"]],
  })
  return rows.map((row) => publicStock(row, row.Product))
}

export async function getStock(actor, id) {
  const where = { id, store_id: actor.store_id, deleted_at: null }
  if (actor.role !== "store_admin") where.location_id = actor.location_id
  const row = await ProductStock.findOne({
    where,
    include: [{ model: Product }],
  })
  if (!row) throw new NotFoundError("Stock not found")
  return publicStock(row, row.Product)
}

export async function listLowStocks(actor, query = {}) {
  const locationId = resolveLocationId(
    actor,
    query.locationId || query.location_id
  )
  const where = { store_id: actor.store_id, deleted_at: null }
  if (locationId) where.location_id = locationId

  const rows = await ProductStock.findAll({
    where,
    include: [{ model: Product }],
  })

  return rows
    .map((row) => publicStock(row, row.Product))
    .filter((row) => row.is_low)
}

// Written by a sale, refund or transfer: the quantity was settled there.
const SETTLED_REASONS = ["sale", "refund", "custom_sale", "transfer"]

/**
 * Why a product cannot have this quantity by its unit (2.5 kg is fine, 2.5 pieces is not), or null.
 * otherwise = a second number that makes it fine: a change that is whole, or that leaves a whole stock.
 */
export async function unitQtyProblem(product, qty, { otherwise = null, transaction } = {}) {
  const fits = (row) => fitsUnit(row, qty) || (otherwise != null && fitsUnit(row, otherwise))
  if (!product || fits(product)) return null
  // A variant is counted in its product's unit (its own copy can be from before the unit was changed).
  const parent = product.parent_product_id ? await Product.findByPk(product.parent_product_id, { attributes: ["unit"], transaction }) : null
  const counted = { title: product.title, unit: parent?.unit ?? product.unit, is_weight_based: product.is_weight_based }
  return fits(counted) ? null : wholeQtyMessage(counted)
}

export async function applyStockDelta(
  {
    storeId,
    storeIdInt,
    location,
    productId,
    delta,
    movement_type,
    reason,
    reason_note,
    staff_id,
    supplier_id,
    order_id,
    low_stock_threshold,
    expiry_date,
    visibility,
    // Lots: lot_id = the lot to use (number or UUID); return_lots = a refund: the lots the sale took
    // [{ lot_id, qty }]; received_at = when a new lot came in (default now).
    lot_id,
    return_lots,
    received_at,
    // A transfer in: the supplier the lot came from (the movement itself names none).
    lot_supplier_id,
    // A sale: the stock may go below 0.
    allow_negative = false,
    // When it happened (a sale made offline reaches the server later); left out = now.
    moved_at,
    // The rest of a deleted lot goes whatever it is.
    any_qty = false,
    // A pack product: how many of the delta's units are loose (left out = whole packs first), or
    // loose_target = the loose units there are now (a count).
    loose_delta,
    loose_target,
  },
  { transaction }
) {
  if (!transaction) throw new AppError("Stock change requires a transaction", 500)
  if (!location) throw new AppError("location is required", 400)

  // Lock the stock row: two tills selling the same product at once must not both read
  // the old qty and overwrite each other (lost update / oversell).
  let row = await ProductStock.findOne({
    where: { location_id: location.id, product_id: productId },
    transaction,
    lock: transaction.LOCK.UPDATE,
  })
  const oldQty = row ? Number(row.qty) : 0
  const newQty = oldQty + Number(delta)
  // Stock out by hand cannot go below 0. Stock in always can come: tills sell below 0, and what comes
  // back or in may not fill that yet.
  if (newQty < 0 && Number(delta) < 0 && !allow_negative) throw new AppError("qty cannot be negative", 400)

  const product = await Product.findByPk(productId, { transaction })
  const wrongQty = any_qty || SETTLED_REASONS.includes(reason) ? null : await unitQtyProblem(product, newQty, { otherwise: delta, transaction })
  if (wrongQty) throw new AppError(wrongQty, 400)

  // unit_sold = units sold so far here: a sale (including a manual sale adjustment) adds the
  // units that left, a refund takes back the units that came back.
  const oldSold = row ? Number(row.unit_sold || 0) : 0
  const soldDelta = ["sale", "refund"].includes(reason) ? -Number(delta) : 0
  const newSold = Math.max(0, oldSold + soldDelta)

  // The lots: stock in makes / fills a lot, stock out takes the soonest expiry first (FEFO).
  const signedDelta = Number(delta)
  let lots = []
  if (signedDelta !== 0) {
    lots = await moveLots(
      {
        storeId,
        storeIdInt,
        location,
        productId,
        delta: signedDelta,
        lotRef: lot_id,
        expiry: signedDelta > 0 ? expiry_date : undefined,
        returnTo: return_lots,
        source: lotSource(movement_type, reason),
        receivedAt: received_at,
        supplierId: signedDelta > 0 ? lot_supplier_id ?? supplier_id ?? null : undefined,
      },
      transaction
    )
    if (signedDelta > 0 && oldQty < 0) await coverShortage(lots, Math.min(signedDelta, -oldQty), transaction)
  } else if (expiry_date !== undefined) {
    await setLotExpiry({ storeId, location, productId, lotRef: lot_id, expiry: expiry_date }, transaction)
  }

  // Sealed packs and loose units (packSplit.util.js).
  const split = moveSplit(product, { qty: oldQty, looseQty: row?.loose_qty, delta: signedDelta, looseDelta: loose_delta, looseTarget: loose_target })
  const patch = { qty: newQty, loose_qty: split.loose_qty, unit_sold: newSold }
  if (low_stock_threshold !== undefined) patch.low_stock_threshold = low_stock_threshold
  // The stock row shows the soonest expiry still in stock (each lot keeps its own).
  const soonest = await soonestExpiry(location.id, productId, transaction)
  patch.expiry_date = soonest ?? (signedDelta === 0 && expiry_date !== undefined && !lot_id ? expiry_date : null)
  // A deleted stock entry comes back with the next movement.
  if (row?.deleted_at) patch.deleted_at = null

  if (!row) {
    row = await ProductStock.create(
      {
        store_id: storeId,
        store_id_int: storeIdInt,
        location_id: location.id,
        location_id_int: location.location_id_int,
        product_id: productId,
        ...copyVisibility(product),
        ...patch,
      },
      { transaction }
    )
  } else {
    await row.update(patch, { transaction })
  }

  // One movement per lot it moved: a stock out that takes from two lots is two movements, each with its
  // own lot, qty and qty_after. Without lots (nothing to move them in) it is one movement.
  const movements = []
  const signed = Number(delta)
  if (signed !== 0) {
    let running = oldQty
    // How much of each movement was loose, kept with its lot: editing / deleting it undoes the same.
    let looseLeft = split.loose_moved
    for (const lot of lots.length ? lots : [null]) {
      const part = lot ? Number(lot.qty) : signed
      running = Number((running + part).toFixed(4))
      let loose = null
      if (lot && looseLeft != null) {
        loose = Math.sign(looseLeft) === Math.sign(part) ? Math.sign(part) * Math.min(Math.abs(looseLeft), Math.abs(part)) : 0
        looseLeft = Number((looseLeft - loose).toFixed(4))
      }
      movements.push(
        await StockMovement.create(
          {
            store_id: storeId,
            store_id_int: storeIdInt,
            movement_number: await nextStockMovementNumber(storeId, transaction),
            location_id: location.id,
            location_id_int: location.location_id_int,
            product_id: productId,
            movement_type,
            reason,
            reason_note: reason_note || null,
            qty: part,
            qty_after: running,
            unit_sold: newSold,
            staff_id: staff_id || null,
            supplier_id: supplier_id || null,
            order_id: order_id || null,
            lot_id: lot?.lot_id || null,
            lots: lot ? [loose == null ? lot : { ...lot, loose }] : null,
            // The time of the sale / refund, never one still to come.
            ...(moved_at && new Date(moved_at) < new Date() ? { created_at: new Date(moved_at) } : {}),
            // A manual movement may name its own visibility; otherwise it follows the stock row.
            ...(visibility || copyVisibility(row)),
          },
          { transaction }
        )
      )
    }
  }

  // Real-time sync: sent once the transaction commits, one event for every product it touched here.
  await publish({ storeId, type: "stock.changed", locationId: location.id, productIds: [productId] }, { transaction })

  // movement = the first one (movements has them all).
  return { stock: row, movement: movements[0] || null, movements, qty: newQty, lots, loose_moved: split.loose_moved }
}

export async function putStock(actor, productId, fields) {
  const product = await getProduct(actor.store_id, productId)
  let locationId = resolveLocationId(actor, fields.location_id)
  if (!locationId) {
    const store = await Store.findByPk(actor.store_id)
    locationId = store?.default_location_id || null
  }
  if (actor.role !== "store_admin" && fields.location_id && fields.location_id !== actor.location_id) {
    throw new ForbiddenError("You can only change stock at your location")
  }
  const location = await loadLocation(actor.store_id, locationId)

  return sequelize.transaction(async (transaction) => {
    const existing = await ProductStock.findOne({
      where: { location_id: location.id, product_id: product.id },
      transaction,
    })
    const oldQty = existing ? Number(existing.qty) : 0
    let newQty = oldQty
    if (fields.qty !== undefined) newQty = Number(fields.qty)
    else if (fields.delta !== undefined) newQty = oldQty + Number(fields.delta)

    const signed = newQty - oldQty
    const derived = signed > 0 ? "stock_in" : signed < 0 ? "stock_out" : "adjustment"
    // A sent movement_type must match the direction: stock_in adds, stock_out takes away.
    if (fields.movement_type === "stock_in" && signed < 0) {
      throw new AppError("stock_in cannot lower the stock", 400)
    }
    if (fields.movement_type === "stock_out" && signed > 0) {
      throw new AppError("stock_out cannot raise the stock", 400)
    }
    const movement_type = fields.movement_type || derived
    const reason =
      fields.reason ||
      (oldQty !== 0 ? (signed > 0 ? "purchase" : "count") : "opening_balance")

    const { stock } = await applyStockDelta(
      {
        storeId: actor.store_id,
        storeIdInt: actor.store_id_int,
        location,
        productId: product.id,
        delta: signed,
        movement_type,
        reason,
        reason_note: fields.reason_note,
        staff_id: actor.id,
        low_stock_threshold: fields.low_stock_threshold,
        expiry_date: fields.expiry_date,
      },
      { transaction }
    )

    return publicStock(stock, product)
  })
}

// ---- Stock edit (dashboard: Product Stock & Expiry; POS sync) ----

/** A stock entry by its UUID (the dashboard's delete); a manager / cashier only at their location. */
async function findStockEntry(actor, id, transaction) {
  const where = { id, store_id: actor.store_id, deleted_at: null }
  if (actor.role !== "store_admin") where.location_id = actor.location_id
  const row = await ProductStock.findOne({ where, transaction, lock: transaction.LOCK.UPDATE })
  if (!row) throw new NotFoundError("Stock entry not found")
  return row
}

/**
 * One row of PATCH /product-stocks/bulk: the stock of a product (or variant) at a location.
 * qty = the new total (or delta +/-, or number_of_packs + loose_units for a pack product, with or
 * without their total as qty),
 * expiry_date, low_stock_threshold. A qty change writes a movement (adjustment / count unless
 * movement_type / reason are sent). Returns { movementId, stockId } for stockEditRows().
 */
export async function editStock(actor, productId, locationRef, fields) {
  const locationId = resolveLocationId(actor, locationRef)
  if (!locationId) throw new AppError("location_id is required", 400)
  const location = await loadLocation(actor.store_id, locationId)
  // A manager / cashier may name their own location (number or UUID), never another one.
  if (actor.role !== "store_admin" && locationRef && (await loadLocation(actor.store_id, locationRef)).id !== location.id) {
    throw new ForbiddenError("You can only change stock at your location")
  }
  const product = await Product.findOne({ where: { id: productId, store_id: actor.store_id } })
  if (!product) throw new NotFoundError("Product not found")
  if (product.has_variants) throw new AppError(`${product.title} has variants: send variant_id (the variant number)`, 400)

  let qty = fields.qty
  let loose
  if (fields.number_of_packs !== undefined || fields.loose_units !== undefined) {
    ;({ qty, loose } = stockInUnits(product, fields))
  }

  return sequelize.transaction(async (transaction) => {
    const row = await ProductStock.findOne({
      where: { location_id: location.id, product_id: product.id },
      transaction,
      lock: transaction.LOCK.UPDATE,
    })
    // One lot: qty / packs are that lot's new total; otherwise the whole stock's.
    const lot = fields.lot_id ? await findLot(actor.store_id, fields.lot_id, { locationId: location.id, productId: product.id, transaction }) : null
    const oldQty = lot ? Number(lot.qty) : row ? Number(row.qty) : 0
    const newQty = qty !== undefined ? qty : fields.delta !== undefined ? oldQty + fields.delta : oldQty
    const signed = newQty - oldQty
    if (fields.movement_type === "stock_in" && signed < 0) throw new AppError("stock_in cannot lower the stock", 400)
    if (fields.movement_type === "stock_out" && signed > 0) throw new AppError("stock_out cannot raise the stock", 400)
    // The split is the whole stock's. A lot that is all of it sets it; one of several lots changes it by
    // what changed in that lot (a lot's own loose units = what does not fill a pack).
    const splitFields = {}
    if (loose !== undefined) {
      const wholeStock = !lot || oldQty === Number(row?.qty || 0)
      if (wholeStock) splitFields.loose_target = loose
      else splitFields.loose_delta = loose - (splitStock(product, oldQty)?.loose || 0)
    }
    const { stock, movement } = await applyStockDelta(
      {
        storeId: actor.store_id,
        storeIdInt: actor.store_id_int,
        location,
        productId: product.id,
        delta: signed,
        movement_type: fields.movement_type || "adjustment",
        reason: fields.reason || (row ? "count" : "opening_balance"),
        reason_note: fields.reason_note,
        staff_id: actor.id,
        low_stock_threshold: fields.low_stock_threshold,
        // With a lot, a new expiry date is set on it below (a qty change keeps it in that lot).
        ...(lot && signed !== 0 ? {} : { expiry_date: fields.expiry_date }),
        lot_id: lot ? lot.id : undefined,
        ...splitFields,
      },
      { transaction }
    )
    if (lot && signed !== 0 && fields.expiry_date !== undefined) {
      await applyStockDelta(
        { storeId: actor.store_id, storeIdInt: actor.store_id_int, location, productId: product.id, delta: 0, expiry_date: fields.expiry_date, lot_id: lot.id },
        { transaction }
      )
    }
    return { movementId: movement?.id || null, stockId: stock.id, lotId: lot?.id || null }
  })
}

/**
 * DELETE /product-stocks/:id — soft delete: the qty goes to 0 through an adjustment movement
 * (reason other), then the entry leaves the stock & expiry lists. A later movement brings it back.
 */
export async function deleteStockEntry(actor, id, { reason_note, productId = null, locationRef = null } = {}) {
  // A lot (its number with the product, or its UUID): only that lot (its qty goes to 0, then it
  // leaves the lists).
  if (/^\d+$/.test(String(id)) || (await StockLot.count({ where: { id: String(id), store_id: actor.store_id } }))) {
    return deleteLot(actor, id, { reason_note, productId, locationRef })
  }
  return sequelize.transaction(async (transaction) => {
    const row = await findStockEntry(actor, id, transaction)
    const location = await Location.findByPk(row.location_id, { transaction })
    const result = await applyStockDelta(
      {
        storeId: row.store_id,
        storeIdInt: row.store_id_int,
        location,
        productId: row.product_id,
        delta: -Number(row.qty),
        movement_type: "adjustment",
        reason: "other",
        reason_note: `Stock entry deleted${reason_note ? `: ${reason_note}` : ""}`,
        staff_id: actor.id,
      },
      { transaction }
    )
    await ProductStock.update({ deleted_at: new Date() }, { where: { id: row.id }, transaction })
    return { movementId: result.movement?.id || null, stockId: row.id }
  })
}

/**
 * DELETE /product-stocks/:lotNumber — soft delete of one lot: its qty goes to 0 through an
 * adjustment movement (reason other), then it leaves the stock & expiry lists. The rest of the
 * stock (its other lots) stays.
 */
async function deleteLot(actor, ref, { reason_note, productId, locationRef } = {}) {
  const locationId = locationRef ? (await loadLocation(actor.store_id, locationRef)).id : null
  return sequelize.transaction(async (transaction) => {
    const lot = await findLot(actor.store_id, ref, { productId, locationId, transaction })
    if (actor.role !== "store_admin" && lot.location_id !== actor.location_id) throw new NotFoundError(`Lot ${ref} not found`)
    const location = await Location.findByPk(lot.location_id, { transaction })
    const result = Number(lot.qty) > 0
      ? await applyStockDelta(
          {
            storeId: lot.store_id,
            storeIdInt: lot.store_id_int,
            location,
            productId: lot.product_id,
            delta: -Number(lot.qty),
            movement_type: "adjustment",
            reason: "other",
            reason_note: `Lot ${lot.lot_number} deleted${reason_note ? `: ${reason_note}` : ""}`,
            staff_id: actor.id,
            lot_id: lot.id,
            any_qty: true,
          },
          { transaction }
        )
      : null
    await lot.update({ deleted_at: new Date() }, { transaction })
    // An empty lot leaves the lists too (no stock change went through applyStockDelta for it).
    await publish({ storeId: lot.store_id, type: "stock.changed", locationId: lot.location_id, productIds: [lot.product_id] }, { transaction })
    const stock = await ProductStock.findOne({ where: { location_id: lot.location_id, product_id: lot.product_id }, transaction })
    return { movementId: result?.movement?.id || null, stockId: stock?.id || null, lotId: lot.id }
  })
}

export { loadLocation, resolveLocationId }
