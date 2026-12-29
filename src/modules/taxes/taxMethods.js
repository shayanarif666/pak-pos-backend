import { PAYMENT_METHOD } from "../../db/enums.js"

/** The methods a tax can have a rate of its own for. Cash is the tax's value; a mixed payment uses each part's. */
export const TAX_METHODS = PAYMENT_METHOD.filter((method) => !["cash", "mixed"].includes(method))

/** method_values as saved (an object, or its text) → { card: 8 }, or null when every method pays the same. */
export function methodValuesOf(tax) {
  let raw = tax?.method_values
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw)
    } catch {
      raw = null
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const entries = TAX_METHODS.filter((method) => raw[method] != null && raw[method] !== "" && !Number.isNaN(Number(raw[method])))
    .map((method) => [method, Number(raw[method])])
  return entries.length ? Object.fromEntries(entries) : null
}

/** What a tax charges when paid by method: the method's own rate, else its value (cash, udhaar, no method yet). */
export function taxValueFor(tax, method) {
  return Number(methodValuesOf(tax)?.[method] ?? tax?.value ?? 0)
}
