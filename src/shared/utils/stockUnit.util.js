import { AppError } from "../errors/AppError.js"

/**
 * stock_unit of a stock row: what its qty counts — "unit" (loose items, the default) or "pack"
 * (whole packs of a pack product). Stock is always kept in loose items.
 */
export function parseStockUnit(value, label) {
  if (value === undefined || value === null || value === "") return "unit"
  const unit = String(value).trim().toLowerCase()
  if (!["unit", "pack"].includes(unit)) throw new AppError(`${label} must be unit or pack`, 400)
  return unit
}

/** One count of a stock row (qty, number_of_packs, loose_units): a number >= 0 (signed: + or -), or undefined when not sent. */
export function parseCount(entry, key, label, { integer = false, signed = false } = {}) {
  if (entry[key] == null || entry[key] === "") return undefined
  const value = Number(entry[key])
  if (Number.isNaN(value) || (value < 0 && !signed) || (integer && !Number.isInteger(value))) {
    throw new AppError(`${label}.${key} must be a ${integer ? "whole " : ""}number${signed ? "" : " >= 0"}`, 400)
  }
  return value
}

/** The qty in loose items: packs × pack_size for stock_unit "pack" (pack products only). */
export function toItemQty(product, qty, stockUnit) {
  if (stockUnit !== "pack") return qty
  const packSize = Number(product?.pack_size)
  if (!product?.is_pack_product || !(packSize >= 1)) {
    throw new AppError(`${product?.title || "This product"} is not a pack product: send stock_unit unit`, 400)
  }
  return Number(qty) * packSize
}

// Units that are measured, so half of one can be sold; every other unit (piece, box, bottle…) is counted.
const MEASURED_UNITS = new Set(["kg", "gram", "liter", "ml", "meter", "yard", "dozen"])

/** Can the stock of a product be this number? 2.5 only fits one that is measured or sold by weight. */
export function fitsUnit(product, qty) {
  return Number.isInteger(Math.round(Number(qty) * 10000) / 10000) || Boolean(product?.is_weight_based) || MEASURED_UNITS.has(product?.unit)
}

export const wholeQtyMessage = (product) => `${product?.title || "This product"} is counted by the ${product?.unit || "piece"}: the quantity must be a whole number`
