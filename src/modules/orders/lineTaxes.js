/**
 * The tax of an order line as it was charged. The till sends it twice: tax_amount (what the customer
 * paid) and taxes[], the same tax per level. A till that takes the order discount off before the tax
 * may still send taxes[] worked out on the full price, so the levels add up to more than was charged
 * (18 + 6 for a tax_amount of 21.60). Both are saved as sent; a report counts tax_amount and shares
 * it over the levels.
 */
const r2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100

const list = (value) => {
  if (Array.isArray(value)) return value
  if (typeof value !== "string" || !value) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/** amounts made to add up to total, each keeping its share; the largest takes the paisa left by rounding. */
export function shareOut(amounts, total) {
  const sum = r2(amounts.reduce((acc, value) => acc + Number(value || 0), 0))
  if (sum <= 0 || sum === r2(total)) return amounts.map((value) => r2(value || 0))
  const out = amounts.map((value) => r2((Number(value || 0) * total) / sum))
  const left = r2(total - out.reduce((acc, value) => acc + value, 0))
  const largest = out.indexOf(Math.max(...out))
  out[largest] = r2(out[largest] + left)
  return out
}

/** Tax charged on the whole line; a line without tax_amount falls back on its levels. */
function chargedTax(item, levels) {
  if (item.tax_amount === null || item.tax_amount === undefined) return r2(levels.reduce((acc, value) => acc + value, 0))
  return r2(item.tax_amount)
}

/** { sales_tax, product_tax, category_tax, tax } of the whole line, the three adding up to tax. */
export function lineTaxLevels(item) {
  const levels = [item.sales_tax_amount, item.product_tax_amount, item.category_tax_amount].map((value) => Number(value || 0))
  const tax = chargedTax(item, levels)
  // Charged, but the till did not say by which tax: counted as the store's.
  const [sales_tax, product_tax, category_tax] = levels.some((value) => value > 0) ? shareOut(levels, tax) : [tax, 0, 0]
  return { sales_tax, product_tax, category_tax, tax }
}

/** line_taxes with the amounts that were charged (by_method too). */
export function chargedLineTaxes(item) {
  const taxes = list(item.line_taxes)
  if (!taxes.length) return []
  const sent = taxes.map((tax) => Number(tax.amount || 0))
  const amounts = shareOut(sent, chargedTax(item, sent))
  return taxes.map((tax, index) => {
    const parts = list(tax.by_method)
    if (amounts[index] === r2(sent[index])) return tax
    const shares = shareOut(parts.map((part) => part.amount), amounts[index])
    return {
      ...tax,
      amount: amounts[index],
      ...(parts.length ? { by_method: parts.map((part, i) => ({ ...part, amount: shares[i] })) } : {}),
    }
  })
}
