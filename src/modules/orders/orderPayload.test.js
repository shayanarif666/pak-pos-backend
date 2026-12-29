import test from "node:test"
import assert from "node:assert/strict"
import { parseOrderV2 } from "./orderPayload.js"
import { SAMPLE_ORDERS } from "./orderPayload.sample.js"

const clone = (value) => JSON.parse(JSON.stringify(value))
const fails = (order, pattern) => assert.throws(() => parseOrderV2(order), (error) => pattern.test(error.message) && error.statusCode === 400)

test("the four sample orders add up", () => {
  for (const order of SAMPLE_ORDERS) {
    const input = parseOrderV2(clone(order))
    assert.equal(input.total_amount, order.summary.total_amount)
    assert.equal(input.items.length, order.order_items.length)
  }
})

test("an order discount is a share of the lines' totals together", () => {
  const input = parseOrderV2(clone(SAMPLE_ORDERS[0]))
  assert.equal(input.order_discount.amount, 11.21)
  const fixed = parseOrderV2(clone(SAMPLE_ORDERS[2]))
  assert.equal(fixed.order_discount.amount, 100)
})

test("the split payment: each method pays its part of the tax at its own rate, no surcharge", () => {
  const input = parseOrderV2(clone(SAMPLE_ORDERS[2]))
  assert.equal(input.payment_method, "mixed")
  assert.deepEqual(input.payments.map((row) => [row.bill_share, row.tax_amount, row.surcharge_amount]), [[501, 129.03, 0], [334, 48.62, 0]])
  assert.deepEqual(input.items[0].priced.taxes[0].by_method.map((row) => [row.method, row.value, row.amount]), [["cash", 18, 100.98], ["card", 8, 29.92]])
})

test("the samples' own figures agree: lines, by_method, payments and summary", () => {
  const near = (a, b, slack = 0.011) => assert.ok(Math.abs(a - b) <= slack, `${a} is not ${b}`)
  const sum = (rows, pick) => rows.reduce((total, row) => total + pick(row), 0)
  for (const { order_items, payments, summary } of SAMPLE_ORDERS) {
    for (const line of order_items) {
      near(line.gross_amount - line.discount_amount, line.subtotal)
      near(sum(line.taxes, (tax) => tax.amount), line.tax_amount)
      near(line.subtotal + line.tax_amount, line.total)
      for (const tax of line.taxes) {
        if (!tax.by_method) near((line.subtotal * tax.value) / 100, tax.amount)
        else {
          near(sum(tax.by_method, (row) => row.amount), tax.amount)
          near(sum(tax.by_method, (row) => row.taxable), line.subtotal)
          tax.by_method.forEach((row) => near((row.taxable * row.value) / 100, row.amount))
        }
      }
    }
    near(sum(order_items, (line) => line.tax_amount), summary.tax_amount)
    near(sum(payments, (row) => row.tax_amount), summary.tax_amount)
    near(sum(payments, (row) => row.bill_amount), summary.subtotal - summary.order_discount_amount)
    // Cash is rounded to the whole rupee.
    payments.forEach((row) => near(row.bill_amount + row.tax_amount, row.amount, row.method === "cash" ? 0.5 : 0.011))
    near(sum(payments, (row) => row.amount), summary.total_amount)
  }
})

test("two bundles in one order", () => {
  const input = parseOrderV2(clone(SAMPLE_ORDERS[3]))
  assert.deepEqual(input.bundles.map((bundle) => bundle.id), [1, 2])
  assert.deepEqual(input.items.map((line) => `${line.bundle_id}:${line.bundle_role}`), ["1:buy", "1:reward", "2:buy", "2:buy"])
})

test("every figure is saved as sent, even one that does not add up", () => {
  const order = clone(SAMPLE_ORDERS[0])
  // 100 with 5% off is 95; the till sent 92, a total of 107.1 and a tax of 17.1 — all kept as they are.
  order.order_items[0].subtotal = 92
  order.order_items[0].total = 107.1
  order.order_items[0].discount[0].value = 10
  order.summary.total_amount = 150
  order.summary.subtotal = 92
  const input = parseOrderV2(order)
  assert.equal(input.items[0].priced.subtotal, 92)
  assert.equal(input.items[0].priced.total, 107.1)
  assert.equal(input.items[0].priced.discount.amount, 5)
  assert.equal(input.total_amount, 150)
  assert.equal(input.lines_subtotal, 92)
})

test("a till not updated yet: its payment surcharge and amount are saved as sent", () => {
  const off = clone(SAMPLE_ORDERS[2])
  off.payments[0] = { method: "cash", bill_amount: 1000, surcharge_active: true, type: "percentage", value: 16, surcharge_amount: 160, amount: 1160, paid: 1200 }
  off.payments[1].surcharge_amount = 4
  off.payments[1].amount = 54.05
  assert.deepEqual(parseOrderV2(off).payments.map((row) => row.surcharge_amount), [160, 4])
  const card = clone(SAMPLE_ORDERS[3])
  card.payments[0].amount = 893
  assert.equal(parseOrderV2(card).payments[0].amount, 893)
  const cash = clone(SAMPLE_ORDERS[0])
  cash.payments[0].amount = 118
  assert.equal(parseOrderV2(cash).payments[0].amount, 118)
})

test("the order discount amount is the summary's", () => {
  const order = clone(SAMPLE_ORDERS[0])
  order.summary.order_discount_amount = 12
  assert.equal(parseOrderV2(order).order_discount.amount, 12)
})

test("ids: category / product / variant / manual have none, store / bulk / bundle discounts need one", () => {
  const owned = clone(SAMPLE_ORDERS[0])
  owned.order_items[0].discount[0].id = 3
  fails(owned, /has no id/)
  const picked = clone(SAMPLE_ORDERS[2])
  picked.order_items[0].discount[1].id = null
  fails(picked, /needs its id/)
  // A custom line may send either.
  const custom = clone(SAMPLE_ORDERS[1])
  custom.order_items[0].discount[0].id = null
  assert.equal(parseOrderV2(custom).items[0].priced.discount.entries[0].id, null)
})

test("tax_exempt / discount_exempt, any qty and any discount type are accepted as sent", () => {
  const taxed = clone(SAMPLE_ORDERS[0])
  taxed.tax_exempt = true
  taxed.discount_exempt = true
  assert.equal(parseOrderV2(taxed).tax_exempt, true)
  const odd = clone(SAMPLE_ORDERS[0])
  odd.order_items[0].qty = 0
  odd.order_discount = { id: null, name: "Odd", type: "flat", value: 5 }
  const parsed = parseOrderV2(odd)
  assert.equal(parsed.items[0].quantity, 0)
  assert.equal(parsed.order_discount.type, "flat")
  // a qty that is not a number is 1; an unknown level is manual (its id kept, not checked)
  const loose = clone(SAMPLE_ORDERS[0])
  loose.order_items[0].qty = "abc"
  loose.order_items[0].discount = [{ id: 7, level: "festival", name: "Eid", type: "fixed", value: 5 }]
  loose.order_items[0].taxes = [{ id: null, level: "city", name: "City tax", type: "percentage", value: 1 }]
  const looseParsed = parseOrderV2(loose).items[0]
  assert.equal(looseParsed.quantity, 1)
  assert.equal(looseParsed.priced.discount.entries[0].level, "manual")
  assert.equal(looseParsed.priced.taxes[0].level, "manual")
  // a custom line without a name, sent with a product_id
  const custom = clone(SAMPLE_ORDERS[0])
  custom.order_items[0] = { ...custom.order_items[0], is_custom: true, name: undefined, variant_id: 3 }
  const customLine = parseOrderV2(custom).items[0]
  assert.equal(customLine.product_id, null)
  assert.equal(customLine.title, "Custom item")
  // missing amounts (line, payment, summary) are 0
  const bare = parseOrderV2({ order_items: [{ product_id: 2, qty: 2 }], payments: [{ method: "cash" }] })
  assert.equal(bare.items[0].unit_price, 0)
  assert.equal(bare.payments[0].amount, 0)
  assert.equal(bare.payments[0].bill_share, 0)
  assert.equal(bare.total_amount, 0)
})

test("bundles must match the lines", () => {
  const missing = clone(SAMPLE_ORDERS[3])
  missing.bundles = [missing.bundles[0]]
  fails(missing, /not in bundles/)
  const unused = clone(SAMPLE_ORDERS[3])
  unused.order_items = unused.order_items.filter((line) => line.bundle_id !== 2)
  unused.summary = { ...unused.summary, gross_amount: 560, items_discount_amount: 120, subtotal: 440, tax_amount: 123.2, surcharge_amount: 0, total_amount: 563.2 }
  unused.payments = [{ method: "cash", bill_amount: 563.2, surcharge_active: false, type: null, value: 0, surcharge_amount: 0, amount: 563, paid: 600 }]
  fails(unused, /on no line/)
})

test("payments are not checked against the bill; the total is the summary's", () => {
  const over = clone(SAMPLE_ORDERS[0])
  over.payments[0].bill_amount = 200
  over.payments[0].surcharge_amount = 32
  over.payments[0].amount = 232
  assert.equal(parseOrderV2(over).payments[0].bill_share, 200)
  const credit = clone(SAMPLE_ORDERS[2])
  credit.payments = [credit.payments[0]]
  credit.summary.surcharge_amount = 160
  // 1000 of the 1050.05 bill is paid, 50.05 stays as udhaar: the total is still the whole bill with the surcharge.
  credit.summary.total_amount = 1210.05
  assert.equal(parseOrderV2(credit).total_amount, 1210.05)
})

test("a split payment's tax: each method's part is kept, tax_amount is no charge on top", () => {
  const order = clone(SAMPLE_ORDERS[0])
  const by_method = [{ method: "cash", value: 15, taxable: 600, amount: 90 }, { method: "card", value: 8, taxable: 400, amount: 32 }]
  order.order_items = [{ product_id: 1, qty: 2, price: 500, subtotal: 1000, tax_amount: 122, total: 1122, taxes: [{ id: 1, level: "store", name: "GST", type: "percentage", value: 15, by_method: [...by_method, null, "x"] }] }]
  order.payments = [{ method: "cash", bill_amount: 600, tax_amount: 90, amount: 690 }, { method: "card", bill_amount: 400, tax_amount: "", amount: 432 }]
  const input = parseOrderV2(order)
  const [tax] = input.items[0].priced.taxes
  assert.deepEqual(tax.by_method, by_method)
  assert.equal(tax.amount, 122)
  assert.deepEqual(input.payments.map((row) => [row.tax_amount, row.surcharge_amount]), [[90, 0], [null, 0]])
})
