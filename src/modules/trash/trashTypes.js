/*
 * What can be in Recently Deleted. Adding a type: put it here, wrap its delete handler in softDelete(type, …)
 * and give it a restore rule in restoreRules.js.
 *
 * number:    the column of the short number people know it by
 * location:  the column of its own location (none = it belongs to the whole store: a manager sees it only
 *            when somebody of their location deleted it)
 * adminOnly: only the store admin deletes it, so only they see and restore it
 * title(row) / detail(row): how the line reads
 */
import { User } from "../auth/user.model.js"
import { Category } from "../catalog/category.model.js"
import { Product } from "../catalog/product.model.js"
import { Customer } from "../customers/customer.model.js"
import { BulkDiscount } from "../discounts/bulkDiscount.model.js"
import { BundleDiscount } from "../discounts/bundleDiscount.model.js"
import { OrderDiscount } from "../discounts/orderDiscount.model.js"
import { StockMovement } from "../inventory/stockMovement.model.js"
import { StockTransfer } from "../inventory/stockTransfer.model.js"
import { Supplier } from "../inventory/supplier.model.js"
import { Location } from "../locations/location.model.js"
import { CashMovement } from "../pos/cashMovement.model.js"
import { RegisterSession } from "../pos/registerSession.model.js"
import { StaffSession } from "../pos/staffSession.model.js"
import { moneyText } from "../stores/currency.service.js"
import { StoreTax } from "../taxes/storeTax.model.js"

/** stock_in → "Stock in" */
const words = (value) => {
  const text = String(value || "").replaceAll("_", " ")
  return text.charAt(0).toUpperCase() + text.slice(1)
}
const nameOf = async (model, id, column = "name") =>
  id ? (await model.findOne({ where: { id }, attributes: [column], paranoid: false }))?.[column] || null : null
const named = (row) => row.name

export const TRASH_TYPES = {
  product: { model: Product, label: "Product", number: "product_number", title: (row) => row.title, detail: (row) => (row.sku ? `SKU ${row.sku}` : null) },
  variant: {
    model: Product,
    label: "Variant",
    number: "variant_number",
    title: async (row) => [await nameOf(Product, row.parent_product_id, "title"), row.variant_name].filter(Boolean).join(" - "),
    detail: (row) => (row.sku ? `SKU ${row.sku}` : null),
  },
  category: { model: Category, label: "Category", number: "category_number", title: named },
  tax: { model: StoreTax, label: "Tax", number: "tax_number", title: named, adminOnly: true },
  supplier: { model: Supplier, label: "Supplier", number: "supplier_number", title: named, detail: (row) => row.phone },
  customer: { model: Customer, label: "Customer", number: "customer_number", title: named, detail: (row) => row.phone, location: "location_id" },
  staff: { model: User, label: "Staff member", number: "user_number", title: named, detail: (row) => words(row.role), location: "location_id" },
  location: { model: Location, label: "Location", number: "location_id_int", title: named, location: "id", adminOnly: true },
  order_discount: { model: OrderDiscount, label: "Order discount", number: "discount_number", title: named },
  bulk_discount: { model: BulkDiscount, label: "Bulk discount", number: "bulk_number", title: (row) => row.name || `Bulk discount #${row.bulk_number}` },
  bundle_discount: { model: BundleDiscount, label: "Bundle discount", number: "bundle_number", title: named },
  stock_movement: {
    model: StockMovement,
    label: "Stock movement",
    number: "movement_number",
    title: async (row) => (await nameOf(Product, row.product_id, "title")) || "Product",
    detail: (row) => `${words(row.movement_type)} ${Number(row.qty) < 0 ? "-" : "+"}${Math.abs(Number(row.qty))}`,
    location: "location_id",
  },
  stock_transfer: {
    model: StockTransfer,
    label: "Stock transfer",
    number: "transfer_number",
    title: (row) => `Transfer #${row.transfer_number}`,
    detail: async (row) => `From ${await nameOf(Location, row.from_location_id)}`,
    location: "from_location_id",
    adminOnly: true,
  },
  cash_movement: {
    model: CashMovement,
    label: "Cash movement",
    number: "movement_number",
    title: async (row) => `${row.type === "pay_in" ? "Pay In" : "Pay Out"} ${(await moneyText(row.store_id))(row.amount)}`,
    detail: (row) => row.reason,
    location: "location_id",
  },
  batch: {
    model: RegisterSession,
    label: "Batch",
    number: "session_number",
    title: (row) => `Batch #${row.session_number}`,
    detail: async (row) => [await nameOf(User, row.cashier_id), row.status].filter(Boolean).join(", "),
    location: "location_id",
  },
  staff_session: {
    model: StaffSession,
    label: "Staff session",
    number: "session_number",
    title: async (row) => (await nameOf(User, row.user_id)) || "Staff session",
    detail: (row) => `Session #${row.session_number}`,
    location: "location_id",
  },
}
export const ADMIN_ONLY_TYPES = Object.keys(TRASH_TYPES).filter((type) => TRASH_TYPES[type].adminOnly)
