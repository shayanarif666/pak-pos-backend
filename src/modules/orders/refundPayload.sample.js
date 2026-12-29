/**
 * The four refunds of the POST /orders/refunds/bulk documentation (they refund the four orders of
 * orderPayload.sample.js): 1) partial, paid cash; 2) partial, paid by card; 3) complete, paid cash, with the order
 * discount; 4) complete, a split payment (cash 630 + card 382.62). The tax goes back as it was charged on the sale (the
 * rate of the method that paid). payments[] says how the shopkeeper gave the money back.
 * The tests parse them and the docs show them.
 */
export const SAMPLE_REFUNDS = [
  {
    local_id: "POS1-R-20261106-0001",
    refunded_at: "2026-11-06T13:00:00.000Z",
    order_id: 2,
    refund_type: "partial",
    reason: "Gift wrap not needed",
    currency: "PKR",
    refund_items: [
      { order_item_id: 1, qty: 1, gross_amount: 300, discount_amount: 30, subtotal: 270, tax_amount: 48.6, total: 318.6 },
    ],
    order_discount_amount: 0,
    total_refunded_amount: 319,
    payments: [{ method: "cash", amount: 319 }],
  },
  {
    local_id: "POS1-R-20261106-0002",
    refunded_at: "2026-11-06T13:10:00.000Z",
    order_id: 4,
    refund_type: "partial",
    reason: "Customer return",
    currency: "PKR",
    refund_items: [
      { order_item_id: 4, qty: 1, gross_amount: 200, discount_amount: 100, subtotal: 100, tax_amount: 13, total: 113 },
    ],
    order_discount_amount: 0,
    total_refunded_amount: 113,
    payments: [{ method: "card", amount: 113 }],
  },
  {
    local_id: "POS1-R-20261107-0001",
    refunded_at: "2026-11-07T09:00:00.000Z",
    order_id: 1,
    refund_type: "complete",
    reason: "Customer changed mind",
    currency: "PKR",
    refund_items: [
      { order_item_id: 1, qty: 1, gross_amount: 100, discount_amount: 5, subtotal: 95, tax_amount: 17.1, total: 112.1 },
    ],
    order_discount_amount: 11.21,
    total_refunded_amount: 101,
    payments: [{ method: "cash", amount: 101 }],
  },
  {
    local_id: "POS1-R-20261107-0002",
    refunded_at: "2026-11-07T10:00:00.000Z",
    order_id: 3,
    refund_type: "complete",
    reason: "Wrong item",
    currency: "PKR",
    refund_items: [
      { order_item_id: 1, qty: 1, gross_amount: 1100, discount_amount: 165, subtotal: 935, tax_amount: 177.65, total: 1112.65 },
    ],
    order_discount_amount: 100,
    total_refunded_amount: 1012.62,
    payments: [
      { method: "cash", amount: 630 },
      { method: "card", amount: 382.62 },
    ],
  },
]

/** The body of POST /orders/refunds/bulk. */
export const SAMPLE_REFUND_BODY = { storeId: 1, locationId: 1, staffId: 1, batchId: 1, refunds: SAMPLE_REFUNDS }
