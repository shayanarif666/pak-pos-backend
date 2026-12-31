import { AppError } from "../errors/AppError.js"
import { toItemQty } from "./stockUnit.util.js"

/*
 * Sealed packs and loose units of a pack product's stock. Stock is kept in units (product_stocks.qty)
 * with how many of them are loose (loose_qty): qty = packs × pack_size + loose. The split is per
 * location, not per lot.
 *
 *  - a pack sold: one pack less, the loose units stay; no sealed pack left = its units come off the loose ones
 *  - a loose unit sold: off the loose units; none left = a pack is opened (1 pack less, + pack_size loose)
 *  - a pack-only product (sell_loose false) has no loose stock: only what does not fill a pack
 */

const round4 = (value) => Math.round((Number(value) + Number.EPSILON) * 10000) / 10000 || 0

/** The pack size of a pack product (1 or more: a 1 kg pack of a kg product is 1), else null. */
export function packSizeOf(product) {
  const size = Number(product?.pack_size)
  return product?.is_pack_product && size >= 1 ? size : null
}

/** What does not fill a whole pack (keeps the sign). */
const remainder = (qty, size) => round4(qty - Math.trunc(round4(qty / size)) * size)

/** { packs, loose } of a stock row's qty and loose_qty; null when the product is not a pack product. */
export function splitStock(product, qty, looseQty = null) {
  const size = packSizeOf(product)
  if (!size) return null
  const total = round4(qty)
  let loose = looseQty == null || !product.sell_loose ? null : round4(looseQty)
  // Saved with another pack size: the units outside the loose ones no longer make whole packs.
  if (loose != null && !Number.isInteger(round4((total - loose) / size))) loose = null
  if (loose == null) loose = remainder(total, size)
  return { packs: Math.round((total - loose) / size), loose }
}

/**
 * The split after the stock moves by `delta` units.
 *  - looseDelta: how many of those units are loose (signed); left out = whole packs first, the rest loose
 *  - looseTarget: the loose units there are now (a count); wins over looseDelta
 * Returns { loose_qty, loose_moved }: loose_qty to save (null = not a pack product), loose_moved = how
 * many of the moved units really were loose (signed; a pack sold out of the loose units is loose).
 */
export function moveSplit(product, { qty, looseQty = null, delta, looseDelta, looseTarget }) {
  const size = packSizeOf(product)
  if (!size) return { loose_qty: null, loose_moved: null }
  const before = splitStock(product, qty, looseQty)
  const total = round4(Number(qty) + Number(delta))
  if (!product.sell_loose) {
    const loose = remainder(total, size)
    return { loose_qty: loose, loose_moved: round4(loose - before.loose) }
  }
  if (looseTarget !== undefined) {
    const loose = round4(looseTarget)
    return { loose_qty: loose, loose_moved: round4(loose - before.loose) }
  }
  let moved = looseDelta === undefined ? remainder(delta, size) : round4(looseDelta)
  // The part that is not loose must be whole packs.
  if (!Number.isInteger(round4((delta - moved) / size))) moved = remainder(delta, size)
  const packsMoved = Math.round((delta - moved) / size)
  let packs = before.packs + packsMoved
  let loose = round4(before.loose + moved)
  if (loose < 0 && packs > 0) {
    // Loose units ran out: packs are opened.
    const opened = Math.min(packs, Math.ceil(round4(-loose / size)))
    packs -= opened
    loose = round4(loose + opened * size)
  } else if (packs < 0 && loose > 0) {
    // No sealed pack left: the pack comes out of the loose units.
    const taken = Math.min(-packs, Math.ceil(round4(loose / size)))
    packs += taken
    loose = round4(loose - taken * size)
  }
  // Packs that left without being there sealed were loose units.
  const missing = packsMoved < 0 ? Math.max(0, -packsMoved - Math.max(0, before.packs)) : 0
  return { loose_qty: loose, loose_moved: round4(moved - missing * size) }
}

/**
 * The stock a client sent for a product, in units: number_of_packs + loose_units (with qty, their total,
 * which must match), or qty alone (qty in packs with stock_unit pack).
 * Returns { qty, loose }: loose undefined = the client did not say. Throws when the numbers do not fit.
 */
export function stockInUnits(product, { qty, number_of_packs, loose_units, stock_unit }, label = "stock") {
  const named = product?.title || product?.name || "This product"
  if (number_of_packs === undefined && loose_units === undefined) {
    return { qty: toItemQty(product, qty, stock_unit), loose: stock_unit === "pack" ? 0 : undefined }
  }
  const size = packSizeOf(product)
  if (!size) {
    // Packs mean nothing here: the qty counts.
    if (qty !== undefined) return { qty, loose: undefined }
    if (number_of_packs) throw new AppError(`${label}: ${named} is not a pack product: send qty (units)`, 400)
    return { qty: loose_units || 0, loose: undefined }
  }
  const packs = number_of_packs || 0
  const loose = loose_units || 0
  // Sold by weight: a part of a pack can come in and be left (2.5 kg of a 1 kg pack).
  if (!product.sell_loose && !product.is_weight_based && loose) {
    throw new AppError(`${label}: ${named} is sold only in whole packs: loose_units must be 0`, 400)
  }
  const total = round4(packs * size + loose)
  if (qty !== undefined && round4(qty) !== total) {
    throw new AppError(`${label}: qty must be ${total} (${packs} packs × ${size} + ${loose} loose), not ${qty}`, 400)
  }
  return { qty: total, loose }
}
