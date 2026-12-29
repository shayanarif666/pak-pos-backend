import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  applyDiscount,
  bogoFreeQty,
  lineTaxAmount,
  lineTaxBreakdown,
  money,
  priceAfterProductDiscount,
  priceCatalogLine,
  productUnitDiscount,
  quoteOrderTotals,
  quoteShipping,
  splitMethodTax,
  splitRefund,
} from "./pricing.service.js"

describe("pricing.service", () => {
  it("rounds money to 2 decimals", () => {
    assert.equal(money(10.126), 10.13)
    assert.equal(money(10.124), 10.12)
  })

  it("applies percentage and fixed discounts", () => {
    assert.equal(applyDiscount(200, "percentage", 10), 20)
    assert.equal(applyDiscount(200, "fixed", 50), 50)
    assert.equal(applyDiscount(20, "fixed", 50), 20)
  })

  it("applies product discount before offers", () => {
    const product = {
      id: "p1",
      selling_price: 100,
      has_product_discount: true,
      discount_type: "percentage",
      discount_value: 10,
    }
    assert.equal(priceAfterProductDiscount(product), 90)
  })

  it("applies the category discount after the product discount", () => {
    const product = {
      id: "p1",
      selling_price: 100,
      has_product_discount: true,
      discount_type: "percentage",
      discount_value: 5,
      category: { discount_type: "percentage", discount_value: 5 },
    }
    assert.equal(productUnitDiscount(product), 9.75)
    assert.equal(priceAfterProductDiscount(product), 90.25)
    const line = priceCatalogLine({ product, quantity: 2 })
    assert.equal(line.discount_amount, 19.5)
    assert.equal(line.subtotal, 180.5)
    assert.equal(line.pricing_source, "product+category")
  })

  it("takes the product discount only where discount_applies_to says (pack / loose / weight / all)", () => {
    const base = { id: "p1", selling_price: 80, pack_selling_price: 500, pack_size: 10, is_pack_product: true, sell_loose: true, has_product_discount: true, discount_type: "percentage", discount_value: 10 }
    // all (default): both the loose unit and the pack get it
    assert.equal(priceAfterProductDiscount(base, null, "loose"), 72)
    assert.equal(priceAfterProductDiscount(base, null, "pack"), 72)
    // pack only: the loose unit stays at its price
    const packOnly = { ...base, discount_applies_to: "pack" }
    assert.equal(priceAfterProductDiscount(packOnly, null, "loose"), 80)
    assert.equal(priceAfterProductDiscount(packOnly, null, "pack"), 72)
    const packLine = priceCatalogLine({ product: packOnly, quantity: 1, saleUnit: "pack" })
    assert.equal(packLine.discount_amount, 50)
    assert.equal(packLine.subtotal, 450)
    const looseLine = priceCatalogLine({ product: packOnly, quantity: 3, saleUnit: "unit" })
    assert.equal(looseLine.discount_amount, 0)
    assert.equal(looseLine.subtotal, 240)
    // loose only: the pack is sold at its full price
    const looseOnly = { ...base, discount_applies_to: "loose" }
    assert.equal(priceCatalogLine({ product: looseOnly, quantity: 1, saleUnit: "pack" }).discount_amount, 0)
    // weight only
    const weight = { id: "p2", selling_price: 150, is_weight_based: true, has_product_discount: true, discount_type: "fixed", discount_value: 10, discount_applies_to: "weight" }
    assert.equal(priceAfterProductDiscount(weight, null, "weight"), 140)
    assert.equal(priceAfterProductDiscount(weight, null, "loose"), 150)
    // the category discount does not care
    const withCategory = { ...packOnly, category: { discount_type: "percentage", discount_value: 10 } }
    assert.equal(priceAfterProductDiscount(withCategory, null, "loose"), 72)
  })

  it("applies category discount when product has none", () => {
    const product = {
      id: "p1",
      selling_price: 100,
      has_product_discount: false,
      category: { discount_type: "percentage", discount_value: 20 },
    }
    assert.equal(priceAfterProductDiscount(product), 80)
  })

  it("never applies an inactive, expired or other-location offer", () => {
    const product = { id: "p1", category_id: "c1", title: "Pepsi", selling_price: 100, has_product_discount: false }
    const offer = (extra) => ({
      id: "o1",
      type: "promotional",
      is_active: true,
      discount_type: "percentage",
      discount_value: 10,
      OfferTargets: [{ category_id: "c1" }],
      ...extra,
    })
    const priced = (row) => priceCatalogLine({ product, quantity: 2, offers: [row], locationId: "l1" })
    assert.equal(priced(offer()).discount_source, "offer")
    assert.equal(priced(offer()).discount_amount, 20)
    assert.equal(priced(offer({ is_active: false })).discount_amount, 0)
    assert.equal(priced(offer({ end_at: "2020-01-01T00:00:00Z" })).discount_amount, 0)
    assert.equal(priced(offer({ location_scope: "selected", offerLocations: [{ location_id: "l2" }] })).discount_amount, 0)
    assert.deepEqual(priced(offer({ is_active: false })).offers, [])
  })

  it("computes BOGO free qty in groups", () => {
    assert.equal(bogoFreeQty(3, 2, 1), 1)
    assert.equal(bogoFreeQty(5, 2, 1), 1)
    assert.equal(bogoFreeQty(6, 2, 1), 2)
  })

  it("does not stack a weaker offer on top of product discount", () => {
    const product = {
      id: "p1",
      category_id: "c1",
      title: "Pepsi",
      sku: "PEP",
      selling_price: 90,
      cost_price: 60,
      has_product_discount: true,
      discount_type: "percentage",
      discount_value: 17,
      unit: "piece",
    }
    const line = priceCatalogLine({
      product,
      quantity: 2,
      offers: [
        {
          id: "o1",
          type: "promotional",
          is_active: true,
          discount_type: "percentage",
          discount_value: 10,
          OfferTargets: [{ product_id: "p1" }],
        },
      ],
    })
    assert.equal(line.pricing_source, "product")
    assert.equal(line.discount_amount, 30.6)
    assert.equal(line.subtotal, 149.4)
  })

  it("applies product, category and sales tax each on the line amount (no stacking)", () => {
    const store = { charge_tax_on_sales: true, sales_tax_rate: 17 }
    const product = { taxes: [{ name: "Import duty", type: "percentage", value: 5 }] }
    const category = { tax_type: "percentage", tax_value: 5 }
    const row = lineTaxBreakdown(store, product, category, 100)
    assert.equal(row.product_tax_amount, 5)
    assert.equal(row.category_tax_amount, 5)
    assert.equal(row.sales_tax_amount, 17)
    assert.equal(row.tax_amount, 27)
  })

  it("adds every tax in a product's list; a fixed tax is per unit", () => {
    const store = { charge_tax_on_sales: true }
    const product = {
      taxes: [
        { name: "GST", type: "percentage", value: 10 },
        { name: "Excise", type: "fixed", value: 2 },
      ],
    }
    const row = lineTaxBreakdown(store, product, null, 300, 3)
    assert.equal(row.product_tax_amount, 36) // 30 + 2 × 3
    assert.deepEqual(row.product_taxes.map((tax) => tax.amount), [30, 6])
  })

  it("quotes 100 + 10% product + 10% sales tax = 120, nothing on top for the payment method", () => {
    const store = { charge_tax_on_sales: true, sales_tax_rate: 10 }
    const product = { taxes: [{ name: "GST", type: "percentage", value: 10 }] }
    const tax = lineTaxBreakdown(store, product, null, 100)
    const quoted = quoteOrderTotals({
      lines: [
        {
          unit_price: 100,
          quantity: 1,
          discount_amount: 0,
          subtotal: 100,
          tax_amount: tax.tax_amount,
          product_tax_amount: tax.product_tax_amount,
          category_tax_amount: 0,
          sales_tax_amount: tax.sales_tax_amount,
          cost_price: 50,
        },
      ],
      store,
      channel: "pos",
    })
    assert.equal(quoted.subtotal, 100)
    assert.equal(quoted.product_tax_amount, 10)
    assert.equal(quoted.sales_tax_amount, 10)
    assert.equal(quoted.line_tax, 20)
    assert.equal(quoted.payment_gst_amount, 0)
    assert.equal(quoted.total_amount, 120)
  })

  it("skips sales tax while the store has it switched off", () => {
    const store = { charge_tax_on_sales: true, sales_tax_rate: 18, sales_tax_enabled: false }
    const product = { taxes: [{ name: "GST", type: "percentage", value: 17 }] }
    const row = lineTaxBreakdown(store, product, null, 100)
    assert.equal(row.sales_tax_amount, 0)
    assert.equal(row.tax_amount, 17)
  })

  it("adds 17% tax after 17% product discount", () => {
    const store = { charge_tax_on_sales: true }
    const product = { taxes: [{ name: "GST", type: "percentage", value: 17 }] }
    assert.equal(lineTaxAmount(store, product, null, 149.4), 25.4)
  })

  it("picks the better of product bulk vs offer, without stacking both", () => {
    const product = {
      id: "p1",
      category_id: "c1",
      title: "Rice",
      sku: "R",
      selling_price: 100,
      cost_price: 60,
      has_product_discount: false,
      has_bulk_discount: true,
      unit: "piece",
    }
    const line = priceCatalogLine({
      product,
      quantity: 10,
      bulkTiers: [{ min_qty: 10, discount_type: "percentage", discount_value: 5 }],
      offers: [
        {
          id: "o1",
          type: "bulk_discount",
          is_active: true,
          min_qty: 10,
          discount_type: "percentage",
          discount_value: 20,
          OfferTargets: [{ product_id: "p1" }],
        },
      ],
    })
    assert.equal(line.pricing_source, "offer_bulk")
    assert.equal(line.discount_amount, 200)
    assert.equal(line.subtotal, 800)
  })

  it("POS shipping is 0 and web uses the flat fee", () => {
    const rule = { flat_fee: 50, free_over_amount: 1000 }
    assert.equal(quoteShipping("pos", rule, 200), 0)
    assert.equal(quoteShipping("web", rule, 200), 50)
    assert.equal(quoteShipping("web", rule, 1000), 0)
  })

  it("quotes Pepsi 90 x2 with 17% discount then 17% tax", () => {
    const lines = [
      {
        unit_price: 90,
        quantity: 2,
        discount_amount: 30.6,
        subtotal: 149.4,
        tax_amount: 25.4,
        cost_price: 60,
      },
    ]
    const quoted = quoteOrderTotals({
      lines,
      store: { charge_tax_on_sales: true },
      channel: "pos",
      paymentMethod: "cash",
    })
    assert.equal(quoted.gross_amount, 180)
    assert.equal(quoted.line_discount_amount, 30.6)
    assert.equal(quoted.subtotal, 149.4)
    assert.equal(quoted.tax_amount, 25.4)
    assert.equal(quoted.total_amount, 174.8)
    assert.equal(quoted.cost_total, 120)
  })

  it("quotes the same goods total for web and POS except shipping", () => {
    const lines = [{ subtotal: 200, tax_amount: 0, cost_price: 50, quantity: 2 }]
    const store = { charge_tax_on_sales: false }
    const rule = { flat_fee: 40, free_over_amount: null }
    const pos = quoteOrderTotals({
      lines,
      store,
      channel: "pos",
      shippingRule: rule,
      paymentMethod: "cash",
    })
    const web = quoteOrderTotals({
      lines,
      store,
      channel: "web",
      shippingRule: rule,
      paymentMethod: "cash",
    })
    assert.equal(pos.subtotal, web.subtotal)
    assert.equal(pos.shipping_fee, 0)
    assert.equal(web.shipping_fee, 40)
    assert.equal(web.total_amount, money(pos.total_amount + 40))
  })
})

describe("a tax with a rate per payment method", () => {
  const GST = { id: 1, name: "GST", type: "percentage", value: 15, method_values: { card: 8, easypaisa: 8 } }
  const store = { charge_tax_on_sales: true, sales_tax_enabled: false }
  const line = (taxable, taxes = [GST], extra = {}, qty = 1) => ({
    taxable,
    taxOf: (method) => lineTaxBreakdown(store, { store_taxes: taxes, ...extra }, null, taxable, qty, method),
  })
  const rows = (result) => result.splits.map(({ method, bill_share, tax_amount, amount, paid, change }) => [method, bill_share, tax_amount, amount, paid, change])

  it("charges the method's own rate; a method without one and no method pay the cash rate", () => {
    const tax = (method) => lineTaxAmount(store, { store_taxes: [GST] }, null, 500, 1, method)
    assert.deepEqual(["cash", "card", "easypaisa", "raast", "credit", null].map(tax), [75, 40, 40, 75, 75, 75])
    assert.equal(lineTaxAmount(store, { store_taxes: [{ ...GST, method_values: { card: 0 } }] }, null, 500, 1, "card"), 0)
    assert.equal(lineTaxAmount(store, { store_taxes: [{ ...GST, method_values: JSON.stringify({ card: 8 }) }] }, null, 500, 1, "card"), 40)
  })

  it("one method: 500 by cash is 575, by card 540, and the line has no by_method", () => {
    const cash = splitMethodTax({ goods: 500, lines: [line(500)], payments: [{ method: "cash", paid: 600 }] })
    assert.deepEqual(rows(cash), [["cash", 500, 75, 575, 600, 25]])
    assert.equal(cash.breakdowns[0].line_taxes[0].by_method, undefined)
    assert.equal(cash.breakdowns[0].line_taxes[0].rate, 15)
    const card = splitMethodTax({ goods: 500, lines: [line(500)], payments: [{ method: "card", amount: 540 }] })
    assert.deepEqual(rows(card), [["card", 500, 40, 540, 540, 0]])
    assert.equal(card.breakdowns[0].line_taxes[0].rate, 8)
    assert.deepEqual(rows(splitMethodTax({ goods: 500, lines: [line(500)], payments: [], paymentMethod: "card" })), [["card", 500, 40, 540, 540, 0]])
  })

  it("split: each method's rate on its own part of the bill", () => {
    const payments = [{ method: "card", amount: 432 }, { method: "cash", paid: 700 }]
    const split = splitMethodTax({ goods: 1000, lines: [line(1000)], payments })
    assert.deepEqual(rows(split), [["card", 400, 32, 432, 432, 0], ["cash", 600, 90, 690, 700, 10]])
    assert.equal(split.line_tax, 122)
    assert.deepEqual(split.breakdowns[0].line_taxes[0].by_method, [
      { method: "card", value: 8, taxable: 400, amount: 32 },
      { method: "cash", value: 15, taxable: 600, amount: 90 },
    ])
    assert.deepEqual(rows(splitMethodTax({ goods: 1000, lines: [line(1000)], payments: [{ method: "card", bill_share: 400 }, { method: "cash", paid: 700 }] })), rows(split))
  })

  it("the parts always add up to the tax and the payments to the bill, whatever the amounts", () => {
    for (let i = 1; i <= 400; i += 1) {
      const amounts = [((i * 37.77) % 300) + 0.33, ((i * 11.13) % 90) + 0.05, ((i * 5.41) % 20) + 0.07].map(money)
      const lines = [line(amounts[0]), line(amounts[1], [GST, { ...GST, id: 2, value: 3, method_values: null }]), line(amounts[2], [GST], { taxes: [{ name: "Excise", type: "fixed", value: 0.33 }] }, 3)]
      const goods = money(amounts.reduce((sum, value) => sum + value, 0))
      const card = money(goods * (((i * 7) % 60) / 100 + 0.1))
      const split = splitMethodTax({ goods, lines, payments: [{ method: "card", amount: card }, { method: "easypaisa", bill_share: money(goods * 0.2) }, { method: "cash", paid: 5000 }] })
      const paid = money(split.splits.reduce((sum, row) => sum + row.amount, 0))
      assert.equal(paid, money(goods + split.line_tax), `total ${i}`)
      assert.equal(money(split.splits.reduce((sum, row) => sum + row.tax_amount, 0)), split.line_tax, `tax ${i}`)
      assert.equal(split.splits[0].amount, card)
      for (const row of split.breakdowns) {
        for (const tax of row.line_taxes) assert.equal(money(tax.by_method.reduce((sum, part) => sum + part.amount, 0)), tax.amount)
        assert.equal(money(row.line_taxes.reduce((sum, tax) => sum + tax.amount, 0)), row.tax_amount)
      }
    }
  })

  it("udhaar is taxed at the cash rate", () => {
    const split = splitMethodTax({ goods: 1000, lines: [line(1000)], payments: [{ method: "card", amount: 432 }] })
    assert.equal(split.splits[0].amount, 432)
    assert.equal(split.line_tax, 122)
    assert.deepEqual(split.breakdowns[0].line_taxes[0].by_method.map((row) => [row.method, row.amount]), [["card", 32], ["credit", 90]])
    const part = splitMethodTax({ goods: 1000, lines: [line(1000)], payments: [{ method: "cash", paid: 575 }] })
    assert.deepEqual(rows(part), [["cash", 500, 75, 575, 575, 0]])
    assert.equal(part.line_tax, 150)
  })

  it("only cash can be overpaid", () => {
    assert.throws(() => splitMethodTax({ goods: 100, lines: [line(100)], payments: [{ method: "easypaisa", amount: 500 }] }))
    assert.throws(() => splitMethodTax({ goods: 100, lines: [line(100)], payments: [{ method: "card", amount: 80 }, { method: "easypaisa", amount: 80 }] }))
  })
})

describe("splitRefund", () => {
  const split = [
    { method: "card", amount: 600, gst_percent: 5 },
    { method: "cash", amount: 937.25, gst_percent: 16 },
  ]

  it("pays one unit of 12 back per method at each method's own payment tax", () => {
    const rows = splitRefund({ buckets: split, fraction: 1 / 12 })
    assert.deepEqual(rows, [
      { method: "card", bill_share: 47.62, payment_tax_percent: 5, payment_tax_amount: 2.38, amount: 50 },
      { method: "cash", bill_share: 67.33, payment_tax_percent: 16, payment_tax_amount: 10.77, amount: 78.1 },
    ])
  })

  it("returns exactly what each method paid once everything is refunded unit by unit", () => {
    const refunded = {}
    for (let unit = 1; unit <= 12; unit += 1) {
      for (const row of splitRefund({ buckets: split, refunded, fraction: unit / 12 })) {
        refunded[row.method] = Number(((refunded[row.method] || 0) + row.amount).toFixed(2))
      }
    }
    assert.deepEqual(refunded, { card: 600, cash: 937.25 })
  })

  it("closes a single cash payment out to the paisa", () => {
    const buckets = [{ method: "cash", amount: 1600.1, gst_percent: 16 }]
    const first = splitRefund({ buckets, fraction: 1 / 12 })
    assert.equal(first[0].amount, 133.34)
    const rest = splitRefund({ buckets, refunded: { cash: 133.34 * 11 }, fraction: 1 })
    assert.equal(rest[0].amount, 133.36)
  })
})
