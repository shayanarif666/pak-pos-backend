/**
 * The four orders of the POST /orders/bulk documentation, every figure worked out by the rules in
 * orderPayload.js: 1) one payment, 2) a custom sale, 3) a split payment, 4) two bundles in one order.
 * The tests parse them (so the figures are checked) and the docs show them.
 */
// GST of the Taxes page: 18% on cash, 8% on card / EasyPaisa / JazzCash / Raast (GET /taxes: value 18, method_values).
// value = the rate of the method that paid. by_method: only on a split payment, what each method was charged.
const GST = (value, amount, by_method) => ({ id: 1, level: "store", name: "GST", type: "percentage", value, amount, ...(by_method ? { by_method } : {}) })
const tax = (level, name, value, amount, by_method) => ({ id: null, level, name, type: "percentage", value, amount, ...(by_method ? { by_method } : {}) })
const bundleDiscount = (id, name, value) => ({ id, level: "bundle", name, type: "percentage", value })

const BUNDLE_1 = "Buy 2 Litre Pepsi Get 1 500ml Free"
const BUNDLE_2 = "Buy 1 Litre & 1 Litre Mountain Dew Get 50% Off"

export const SAMPLE_ORDERS = [
  // 1) Several levels on one line, an order discount from the Discounts page, paid in cash: GST at its cash rate.
  {
    local_id: "1-1-261106-150500-8BFAE7",
    placed_at: "2026-11-06T10:05:00.000Z",
    customer_id: null,
    tax_exempt: false,
    discount_exempt: false,
    order_items: [
      {
        product_id: 1, variant_id: 1, sale_unit: "unit", qty: 1, price: 100,
        gross_amount: 100,
        discount: [{ id: null, level: "category", name: "Beverages 5% off", type: "percentage", value: 5 }],
        discount_amount: 5,
        subtotal: 95,
        taxes: [GST(18, 17.1)],
        tax_amount: 17.1,
        total: 112.1,
      },
    ],
    order_discount: { id: 1, name: "Azaadi Sale", type: "percentage", value: 10 },
    payments: [
      { local_id: "1-1-261106-150500-8BFAE7-P1", method: "cash", bill_amount: 83.79, tax_amount: 17.1, amount: 101, paid: 150 },
    ],
    summary: {
      currency: "PKR",
      total_items: 1, gross_amount: 100, items_discount_amount: 5, subtotal: 95,
      order_discount_amount: 11.21, tax_amount: 17.1,
      total_amount: 101,
    },
  },

  // 2) A custom sale: not in the catalog, so no product_id; the shopkeeper's discount and tax go on it with or without an id.
  {
    local_id: "1-1-261106-162000-3C91D4",
    placed_at: "2026-11-06T11:20:00.000Z",
    customer_id: null,
    tax_exempt: false,
    discount_exempt: false,
    order_items: [
      {
        is_custom: true, name: "Gift wrapping", product_id: null, variant_id: null,
        sale_unit: "unit", qty: 2, price: 300,
        gross_amount: 600,
        discount: [{ id: 2, level: "store", name: "Azaadi Sale", type: "percentage", value: 10 }],
        discount_amount: 60,
        subtotal: 540,
        taxes: [GST(18, 97.2)],
        tax_amount: 97.2,
        total: 637.2,
      },
    ],
    order_discount: null,
    payments: [
      { local_id: "1-1-261106-162000-3C91D4-P1", method: "cash", bill_amount: 540, tax_amount: 97.2, amount: 637, paid: 1000 },
    ],
    summary: {
      currency: "PKR",
      total_items: 1, gross_amount: 600, items_discount_amount: 60, subtotal: 540,
      order_discount_amount: 0, tax_amount: 97.2,
      total_amount: 637,
    },
  },

  // 3) Split payment: 60% of the bill in cash (GST 18%) and 40% by card (GST 8%); a manual order discount.
  {
    local_id: "1-1-261106-170000-A47E0B",
    placed_at: "2026-11-06T12:00:00.000Z",
    customer_id: null,
    tax_exempt: false,
    discount_exempt: false,
    order_items: [
      {
        product_id: 1, variant_id: 4, sale_unit: "pack", qty: 1, price: 1100,
        gross_amount: 1100,
        discount: [
          { id: null, level: "variant", name: "Pepsi pack sale", type: "percentage", value: 5 },
          { id: 2, level: "store", name: "Azaadi Sale", type: "percentage", value: 10 },
        ],
        discount_amount: 165,
        subtotal: 935,
        taxes: [
          GST(18, 130.9, [
            { method: "cash", value: 18, taxable: 561, amount: 100.98 },
            { method: "card", value: 8, taxable: 374, amount: 29.92 },
          ]),
          tax("product", "Import Tax", 5, 46.75, [
            { method: "cash", value: 5, taxable: 561, amount: 28.05 },
            { method: "card", value: 5, taxable: 374, amount: 18.7 },
          ]),
        ],
        tax_amount: 177.65,
        total: 1112.65,
      },
    ],
    order_discount: { id: null, name: "Manager discount", type: "fixed", value: 100 },
    payments: [
      { local_id: "1-1-261106-170000-A47E0B-P1", method: "cash", bill_amount: 501, tax_amount: 129.03, amount: 630, paid: 700 },
      { local_id: "1-1-261106-170000-A47E0B-P2", method: "card", bill_amount: 334, tax_amount: 48.62, amount: 382.62, paid: 382.62 },
    ],
    summary: {
      currency: "PKR",
      total_items: 1, gross_amount: 1100, items_discount_amount: 165, subtotal: 935,
      order_discount_amount: 100, tax_amount: 177.65,
      total_amount: 1012.62,
    },
  },

  // 4) Two bundles in one order: bundle 1 (2 x Pepsi 1L, a 500ml free) and bundle 2 (Pepsi 1L + Mountain Dew 1L, 50% off).
  {
    local_id: "1-1-261106-181000-5D2F68",
    placed_at: "2026-11-06T13:10:00.000Z",
    customer_id: null,
    tax_exempt: false,
    discount_exempt: false,
    order_items: [
      {
        product_id: 1, variant_id: 3, sale_unit: "unit", qty: 2, price: 220,
        bundle_id: 1, bundle_role: "buy",
        gross_amount: 440,
        discount: [],
        discount_amount: 0,
        subtotal: 440,
        taxes: [GST(8, 35.2), tax("category", "GST", 5, 22), tax("product", "Import Tax", 5, 22)],
        tax_amount: 79.2,
        total: 519.2,
      },
      {
        product_id: 1, variant_id: 2, sale_unit: "unit", qty: 1, price: 120,
        bundle_id: 1, bundle_role: "reward",
        gross_amount: 120,
        discount: [bundleDiscount(1, BUNDLE_1, 100)],
        discount_amount: 120,
        subtotal: 0,
        taxes: [GST(8, 0), tax("category", "GST", 5, 0), tax("product", "Import Tax", 5, 0)],
        tax_amount: 0,
        total: 0,
      },
      {
        product_id: 1, variant_id: 3, sale_unit: "unit", qty: 1, price: 220,
        bundle_id: 2, bundle_role: "buy",
        gross_amount: 220,
        discount: [bundleDiscount(2, BUNDLE_2, 50)],
        discount_amount: 110,
        subtotal: 110,
        taxes: [GST(8, 8.8), tax("category", "GST", 5, 5.5), tax("product", "Import Tax", 5, 5.5)],
        tax_amount: 19.8,
        total: 129.8,
      },
      {
        product_id: 5, variant_id: 1, sale_unit: "unit", qty: 1, price: 200,
        bundle_id: 2, bundle_role: "buy",
        gross_amount: 200,
        discount: [bundleDiscount(2, BUNDLE_2, 50)],
        discount_amount: 100,
        subtotal: 100,
        taxes: [GST(8, 8), tax("category", "GST", 5, 5)],
        tax_amount: 13,
        total: 113,
      },
    ],
    bundles: [
      { id: 1, name: BUNDLE_1, reward_type: "free_item", value: null },
      { id: 2, name: BUNDLE_2, reward_type: "percentage", value: 50 },
    ],
    order_discount: null,
    payments: [
      { local_id: "1-1-261106-181000-5D2F68-P1", method: "card", bill_amount: 650, tax_amount: 112, amount: 762, paid: 762 },
    ],
    summary: {
      currency: "PKR",
      total_items: 4, gross_amount: 980, items_discount_amount: 330, subtotal: 650,
      order_discount_amount: 0, tax_amount: 112,
      total_amount: 762,
    },
  },
]

/** The body of POST /orders/bulk. */
export const SAMPLE_BODY = { storeId: 1, locationId: 1, staffId: 2, batchId: 1, device_uid: "72918346501274", orders: SAMPLE_ORDERS }
