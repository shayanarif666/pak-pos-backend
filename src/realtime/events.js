/*
 * Event Catalog: every event a till can receive (GET /sync/events now, the socket later). An event
 * is "thin": its type, what happened (action), where (location; null = the whole store) and the
 * ids of the rows; never the data itself. The till fetches those rows again through the normal
 * APIs. ids: null = too many rows to list, the till refreshes everything of that type.
 *
 * Adding an event: add it here, call publish() where the change is made, add it to the endpoint
 * docs (realtimeDocs.js), and tell the Kotlin side (its SyncEngine `when (type)`).
 * A till that gets a type it does not know does a full sync, so a new type never breaks old tills.
 *
 * ids:   what the numbers in ids are.
 * scope: "store" = every till of the store; "location" = the tills of that location only.
 */
export const EVENTS = {
  "products.changed": {
    scope: "store",
    ids: "product numbers (a variant's change names its product)",
    actions: ["created", "updated", "deleted"],
    pos: "GET /products/:id for each id and replace that product (with its variants); deleted → hide it. (A ?ids= list filter comes with Phase 2.)",
  },
  "stock.changed": {
    scope: "location",
    ids: "product numbers (a variant's stock names its product)",
    actions: ["updated"],
    pos: "GET /products/:id (its stocks) or GET /product-stocks?locationId= and replace the qty of those products",
  },
  "discounts.changed": {
    scope: "store",
    ids: "the discount numbers of data.kind (order = /discounts, bulk = /bulk-discounts, bundle = /bundle-discounts)",
    actions: ["created", "updated", "deleted"],
    pos: "GET the list of data.kind again (or GET /order-discounts for everything)",
  },
}

export const EVENT_ACTIONS = ["created", "updated", "deleted"]

/** Above this many ids an event says ids: null (refresh everything of the type). */
export const MAX_EVENT_IDS = 500

export function assertEvent(type, action) {
  if (!EVENTS[type]) throw new Error(`Unknown sync event type: ${type}`)
  if (!EVENTS[type].actions.includes(action)) throw new Error(`Sync event ${type} has no action ${action}`)
}
