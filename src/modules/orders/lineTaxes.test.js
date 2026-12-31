import test from "node:test"
import assert from "node:assert/strict"
import { chargedLineTaxes, lineTaxLevels, shareOut } from "./lineTaxes.js"

const gst = { level: "store", name: "GST", amount: 18 }
const category = { level: "category", name: "CT", amount: 6 }
const total = (taxes) => Math.round(taxes.reduce((sum, tax) => sum + tax.amount, 0) * 100) / 100

test("levels worked out before the order discount are brought down to the tax charged", () => {
  const item = { tax_amount: "21.60", product_tax_amount: "18.00", category_tax_amount: "6.00", sales_tax_amount: "0.00", line_taxes: [gst, category] }
  assert.deepEqual(lineTaxLevels(item), { sales_tax: 0, product_tax: 16.2, category_tax: 5.4, tax: 21.6 })
  assert.deepEqual(chargedLineTaxes(item).map((tax) => tax.amount), [16.2, 5.4])
})

test("levels that add up to the tax charged stay as sent", () => {
  const item = { tax_amount: 24, product_tax_amount: 18, category_tax_amount: 6, line_taxes: JSON.stringify([gst, category]) }
  assert.deepEqual(chargedLineTaxes(item), [gst, category])
  assert.equal(lineTaxLevels(item).tax, 24)
})

test("the paisa left by rounding is not lost", () => {
  assert.equal(shareOut([48, 13.5, 18.9], 77.31).reduce((sum, value) => Math.round((sum + value) * 100) / 100, 0), 77.31)
  const item = { tax_amount: 7.57, line_taxes: [{ amount: 3.34 }, { amount: 3.33 }, { amount: 3.33 }] }
  assert.equal(total(chargedLineTaxes(item)), 7.57)
})

test("a free line has no tax, and a tax without levels is the store's", () => {
  assert.deepEqual(lineTaxLevels({ tax_amount: 0, product_tax_amount: 18 }), { sales_tax: 0, product_tax: 0, category_tax: 0, tax: 0 })
  assert.deepEqual(lineTaxLevels({ tax_amount: 5 }), { sales_tax: 5, product_tax: 0, category_tax: 0, tax: 5 })
  assert.equal(lineTaxLevels({ product_tax_amount: 18, category_tax_amount: 6 }).tax, 24)
})

test("by_method follows its tax", () => {
  const [tax] = chargedLineTaxes({ tax_amount: 9, line_taxes: [{ amount: 10, by_method: [{ method: "cash", amount: 6 }, { method: "card", amount: 4 }] }] })
  assert.deepEqual(tax.by_method.map((part) => part.amount), [5.4, 3.6])
})
