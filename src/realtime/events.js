/*
 * Event Catalog: every event a till can receive (GET /sync/events now, the socket later). An event
 * is "thin": its type, what happened (action), where (location; null = the whole store) and the
 * ids of the rows; never the data itself. The till fetches those rows again through the normal
 * APIs. ids: null = too many rows to list, the till refreshes everything of that type.
 *
 * Products, stock and discounts are published by their services; the Phase 4 events by model hooks
 * (realtime/modelEvents.js), so every write of those rows (any service, any route) sends one.
 *
 * Adding an event: add it here, call publish() where the change is made (or add the model to
 * modelEvents.js), add it to the endpoint
 * docs (realtimeDocs.js), and tell the Kotlin side (its SyncEngine `when (type)`).
 * A till that gets a type it does not know does a full sync, so a new type never breaks old tills.
 *
 * ids:   what the numbers in ids are. The lists the till refreshes take them back as ?ids=5,7,9
 *        (GET /products, /products/stock, /categories, /customers, /suppliers, /staff, /orders).
 * scope: "store" = every till of the store; "location" = the tills of that location only.
 */
export const EVENTS = {
  "products.changed": {
    scope: "store",
    ids: "product numbers (a variant's change names its product)",
    actions: ["created", "updated", "deleted"],
    pos: "GET /products?ids=… (one call for every id) and replace those products with their variants; an id missing from the reply (deleted / not sold here) → hide it",
  },
  "stock.changed": {
    scope: "location",
    ids: "product numbers (a variant's stock names its product)",
    actions: ["updated"],
    pos: "GET /products/stock?ids=… (every stock row of those products and their variants) and replace their qty",
  },
  "discounts.changed": {
    scope: "store",
    ids: "the discount numbers of data.kind (order = /discounts, bulk = /bulk-discounts, bundle = /bundle-discounts)",
    actions: ["created", "updated", "deleted"],
    pos: "GET the list of data.kind again (or GET /order-discounts for everything)",
  },

  // ---- Phase 4: published by model hooks (realtime/modelEvents.js), every write of the row ----
  "categories.changed": {
    scope: "store",
    ids: "category numbers",
    actions: ["created", "updated", "deleted"],
    pos: "GET /categories?ids=… (an id missing from the reply → hide it); its products' category discount may have changed too",
  },
  "taxes.changed": {
    scope: "store",
    ids: "tax numbers (GET /taxes)",
    actions: ["created", "updated", "deleted"],
    pos: "GET /taxes again",
  },
  "surcharges.changed": {
    scope: "store",
    ids: "surcharge numbers (GET /payment-surcharges)",
    actions: ["created", "updated", "deleted"],
    pos: "GET /payment-surcharges again",
  },
  "customers.changed": {
    scope: "store",
    ids: "customer numbers (a sale / refund / payment on udhaar changes the balance too)",
    actions: ["created", "updated", "deleted"],
    pos: "GET /customers?ids=…",
  },
  "suppliers.changed": {
    scope: "store",
    ids: "supplier numbers",
    actions: ["created", "updated", "deleted"],
    pos: "GET /suppliers?ids=…",
  },
  "locations.changed": {
    scope: "store",
    ids: "location numbers",
    actions: ["created", "updated", "deleted"],
    pos: "GET /locations/lists again",
  },
  "store.settings.changed": {
    scope: "store",
    ids: "none (ids null); data.part = store (GET /stores/me) | currency (GET /currency) | tax_rates (GET /tax-rates)",
    actions: ["created", "updated", "deleted"],
    pos: "GET the settings of data.part again",
  },
  "orders.changed": {
    scope: "location",
    ids: "order numbers (a sale, a payment, a void / cancel, a refund's figures on the order)",
    actions: ["created", "updated", "deleted"],
    pos: "Sales history open: GET /orders?ids=…; otherwise nothing",
  },
  "refunds.changed": {
    scope: "location",
    ids: "refund numbers",
    actions: ["created", "updated", "deleted"],
    pos: "Refund history open: GET /orders/refunds again; otherwise nothing",
  },
  "batches.changed": {
    scope: "location",
    ids: "batch numbers (opened, closed, edited, deleted, and the totals a sale / refund / cash movement adds)",
    actions: ["created", "updated", "deleted"],
    pos: "GET /batches/current (the till's own batch) or GET /batches/:id; a batch of this till closed elsewhere → back to open-batch screen",
  },
  "sessions.changed": {
    scope: "location",
    ids: "staff session numbers (clock in / out, edits)",
    actions: ["created", "updated", "deleted"],
    pos: "GET /staff-sessions/:id (who is clocked in)",
  },
  "cash_movements.changed": {
    scope: "location",
    ids: "cash movement numbers (Pay In / Pay Out)",
    actions: ["created", "updated", "deleted"],
    pos: "Cash movements open: GET /cash-movements/:id for each id",
  },
  // ---- Phase 5: security (model hooks too; the sockets that must stop are closed as well) ----
  "staff.changed": {
    scope: "store",
    ids: "staff (user) numbers: created, edited (name, PIN, role, location, password), deactivated, deleted",
    actions: ["created", "updated", "deleted"],
    pos: "GET /staff?ids=… (the PIN list for offline sign-in; an id missing from the reply = deleted → remove it). The signed-in staff member deactivated / deleted → finish the sale on screen, then sign out",
  },
  "devices.changed": {
    scope: "store",
    ids: "device numbers (registered, renamed, moved, switched on / off)",
    actions: ["created", "updated", "deleted"],
    pos: "GET /devices/lists again (device pickers). This till's own number switched off → the server also sends kicked: lock the till",
  },
  "license.changed": {
    scope: "store",
    ids: "none (ids null); data { status, expires_at } of the license that changed",
    actions: ["created", "updated", "deleted"],
    pos: "status expired / suspended / revoked → block selling (show why); active / trial / pending again → unblock and GET /licenses/current",
  },
  "store.reset": {
    scope: "store",
    ids: "none (ids null)",
    actions: ["updated"],
    pos: "The store's data was cleared: a full sync (as for reset: true)",
  },
}

export const EVENT_ACTIONS = ["created", "updated", "deleted"]

/** Above this many ids an event says ids: null (refresh everything of the type). */
export const MAX_EVENT_IDS = 500

export function assertEvent(type, action) {
  if (!EVENTS[type]) throw new Error(`Unknown sync event type: ${type}`)
  if (!EVENTS[type].actions.includes(action)) throw new Error(`Sync event ${type} has no action ${action}`)
}
