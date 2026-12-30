export const PLAN_TYPE = ["monthly", "yearly"]
export const BUSINESS_TYPE = [
  "grocery",
  "boutique",
  "retail",
  "pharmacy",
  "restaurant",
  "cafe",
  "bakery",
  "electronics",
  "fashion",
  "clothing",
  "beauty",
  "furniture",
  "hardware",
  "sports",
  "books",
  "jewelry",
  "supermarket",
  "convenience",
  "wholesale",
  "other",
]
// "trial": a trial store's license — usable like "active" until it expires (3 days).
export const LICENSE_STATUS = ["pending", "trial", "active", "expired", "revoked", "suspended"]
/** License statuses that let the store work (pending = not yet bound to a till). */
export const USABLE_LICENSE_STATUS = ["pending", "trial", "active"]
/** stores.status: on a free trial, or a paid (purchased) plan. */
export const STORE_STATUS = ["trial", "active"]
/** Days a new trial store runs; after it ends the owner has a few more days to decide. */
export const TRIAL_DAYS = 3
export const TRIAL_DECISION_DAYS = 2
/** plans.reporting_level */
export const REPORTING_LEVEL = ["basic", "standard", "advanced", "custom"]
/** staff_sessions.status: staff attendance (clock in / clock out). */
export const STAFF_SESSION_STATUS = ["clock_in", "clock_out"]
export const USER_ROLE = [
  "superadmin",
  "store_admin",
  "manager",
  "cashier",
  "customer",
]
export const AUTH_TOKEN_TYPE = ["email_verify", "password_reset"]
export const BILLING_STATUS = ["pending", "paid", "failed", "refunded"]
export const ORDER_CHANNEL = ["web", "pos"]
/** Catalog / CRM / stock rows can exist on both channels at once. */
export const RECORD_CHANNEL = ["web", "pos", "both"]
export const ORDER_STATUS = [
  "pending",
  "completed",
  // Some items refunded; the rest of the sale stands.
  "partial_refunded",
  "voided",
  "cancelled",
  "refunded",
]
// partial = paid less than the total; the rest is udhaar (remaining_amount).
export const ORDER_PAYMENT_STATUS = ["pending", "paid", "partial", "failed", "refunded"]
/** Orders that are sales (all or part of them stands): reports and lists count these as sold. */
export const SOLD_ORDER_STATUSES = ["completed", "partial_refunded"]
export const PAYMENT_METHOD = [
  "cash",
  "card",
  "jazzcash",
  "easypaisa",
  "cod",
  "bank_transfer",
  "raast",
  "sadapay",
  "nayapay",
  "upaisa",
  "digital_wallet",
  "cheque",
  "online",
  "other",
  // A split payment (each part has its own method).
  "mixed",
]
/** How each payment method is shown (receipts, reports, the dashboard). */
export const PAYMENT_METHOD_LABEL = {
  cash: "Cash",
  card: "Card",
  jazzcash: "JazzCash",
  easypaisa: "EasyPaisa",
  cod: "Cash on delivery",
  bank_transfer: "Bank transfer",
  raast: "Raast",
  sadapay: "SadaPay",
  nayapay: "NayaPay",
  upaisa: "UPaisa",
  digital_wallet: "Other digital wallet",
  cheque: "Cheque",
  online: "Online payment",
  other: "Other",
  mixed: "Mixed",
}
/** How udhaar is paid back: one method per payment ("mixed" is two payments). */
export const CUSTOMER_PAYMENT_METHOD = PAYMENT_METHOD.filter((method) => !["cod", "mixed"].includes(method))
export const PAYMENT_ROW_STATUS = ["initiated", "success", "failed"]
export const DISCOUNT_TYPE = ["percentage", "fixed"]
/** products.discount_applies_to: what the product discount is taken off: the pack, the loose item, the weight, or all of them. */
export const DISCOUNT_APPLIES_TO = ["all", "pack", "loose", "weight"]
export const TAX_AMOUNT_TYPE = ["percentage", "fixed"]
export const PRODUCT_UNIT = [
  "piece",
  "kg",
  "gram",
  "liter",
  "ml",
  "packet",
  "box",
  "dozen",
  "pair",
  "meter",
  "yard",
  "roll",
  "set",
  "carton",
  "bag",
  "bottle",
  "can",
]
export const OFFER_TYPE = ["flash_sale", "bulk_discount", "bogo", "promotional"]
/** offers.apply_to: what the offer's targets are — set from them (mixed = products and categories). */
export const OFFER_APPLY_TO = ["product", "category", "mixed"]
/** What an offer applies to on a pack product: single items, the whole pack, or both. */
export const OFFER_SALE_UNIT = ["unit", "pack", "both"]
/** How a line was sold / an offer quantity is counted: single units or whole packs. */
export const SALE_UNIT = ["unit", "pack"]
export const STOCK_MOVEMENT_TYPE = [
  "stock_in",
  "stock_out",
  "adjustment",
  "sale",
  "refund",
  "transfer_out",
  "transfer_in",
  "custom_sale",
]
export const STOCK_MOVEMENT_REASON = [
  "purchase",
  "opening_balance",
  "return_to_supplier",
  "customer_return",
  "waste",
  "damage",
  "expiry",
  "theft",
  "count",
  "sale",
  "refund",
  "sync",
  "transfer",
  "custom_sale",
  "other",
]
/** register_sessions (batches = cash drawer): open until the batch is closed. */
export const REGISTER_SESSION_STATUS = ["open", "closed"]
/** Pay In / Pay Out: cash put into (pay_in) or taken out of (pay_out) a till's drawer by hand. */
export const CASH_MOVEMENT_TYPE = ["pay_in", "pay_out"]
/** Who the cash went to / came from: a supplier, a customer, a staff member, or anyone else (party_name). */
export const CASH_MOVEMENT_PARTY = ["supplier", "customer", "staff", "other"]
export const APPROVAL_STATUS = ["pending", "approved", "rejected"]
export const APPROVAL_TYPE = [
  "void_order",
  "cancel_order",
  "pin_override",
  "stock_adjustment",
  "discount_override",
]
export const REVIEW_STATUS = ["pending", "approved", "rejected"]
export const AUDIT_ACTOR_TYPE = ["user", "system"]
export const AUDIT_ACTION = [
  "create",
  "update",
  "delete",
  "login",
  "logout",
  "clock_in",
  "clock_out",
  "sale",
  "void",
  "cancel",
  "refund",
  "pin_override",
  "approve",
  "reject",
  "license_activate",
  "backup",
  "restore",
  "login_failed",
]
export const TRANSFER_STATUS = ["pending", "on_the_way", "completed", "cancelled"]
export const LEDGER_ENTRY_TYPE = ["debit", "credit"]
/**
 * customer_credit_entries.kind (null = a sale, a refund or an entry added by hand):
 * payment / payment_cancel: udhaar paid back, and that payment cancelled; debt_adjustment /
 * paid_adjustment: Edit Customer changed the total debt / the part of it already paid.
 */
export const CREDIT_ENTRY_KIND = ["payment", "payment_cancel", "debt_adjustment", "paid_adjustment"]
/** suppliers.location_scope: delivers to every branch, or only to supplier_locations rows. */
export const SUPPLIER_LOCATION_SCOPE = ["all", "selected"]
export const RECORD_SOURCE = ["web", "pos", "sync"]
