/*
 * How each type comes back. A rule has:
 *   plan(row, saved, ctx)          → { blocked } (why it cannot come back now) or { effect, ask?, … }:
 *                                    effect = what the restore will do, as the portal's dialog says it
 *   apply(row, saved, ctx, plan)     does it (none = only the row itself comes back)
 * row: the deleted record, locked; saved: what the delete kept (deleted_items.data); ctx: { store, actor,
 * transaction, options }.
 */
import { Op } from "sequelize"
import { publish } from "../../realtime/publish.js"
import { assertPlan } from "../../shared/utils/plan.util.js"
import { User } from "../auth/user.model.js"
import { Category } from "../catalog/category.model.js"
import { Product } from "../catalog/product.model.js"
import { ProductStock } from "../catalog/productStock.model.js"
import { BundleDiscountProduct } from "../discounts/bundleDiscountProduct.model.js"
import { BundleDiscountReward } from "../discounts/bundleDiscountReward.model.js"
import { lowestSince, restoreMovement } from "../inventory/stock.service.js"
import { restoreNeeds, restoreTransfer } from "../inventory/transfer.service.js"
import { StockTransferItem } from "../inventory/stockTransferItem.model.js"
import { Location } from "../locations/location.model.js"
import { applySessionCash } from "../pos/registerSession.service.js"
import { RegisterSession } from "../pos/registerSession.model.js"
import { StaffSession } from "../pos/staffSession.model.js"
import { moneyText } from "../stores/currency.service.js"

const many = (count, one, more = `${one}s`) => `${count} ${count === 1 ? one : more}`
const first = (name) => `${name} is deleted too: restore it first`

/** The row itself: not deleted any more, and the columns its delete switched off as they were. */
async function bringBack(row, saved, { transaction }) {
  row.setDataValue("deleted_at", null)
  row.set(saved.before || {})
  await row.save({ transaction })
}

/** The first deleted one of these records, as "why not" (null = all are there). */
async function missing(model, ids, { transaction }, column = "name") {
  const wanted = [...new Set(ids.filter(Boolean))]
  if (!wanted.length) return null
  const rows = await model.findAll({ where: { id: { [Op.in]: wanted } }, attributes: ["id", column, "deleted_at"], paranoid: false, transaction })
  const gone = rows.find((row) => row.deleted_at)
  if (gone) return first(gone[column])
  return rows.length < wanted.length ? "Something it belongs to is not in the store any more" : null
}

const productsChanged = (row, productId, transaction) => publish({ storeId: row.store_id, type: "products.changed", productIds: [productId] }, { transaction })
const discountsChanged = (kind, number) => (row, saved, ctx) =>
  bringBack(row, saved, ctx).then(() => publish({ storeId: row.store_id, type: "discounts.changed", data: { kind }, ids: [row[number]] }, { transaction: ctx.transaction }))

const simple = (effect) => ({ plan: () => ({ effect }), apply: bringBack })

export const RESTORE_RULES = {
  product: {
    async plan(row, saved, ctx) {
      const blocked = await missing(Category, [row.category_id], ctx)
      if (blocked) return { blocked }
      const count = (saved.variants || []).length
      return { effect: `The product${count ? ` and its ${many(count, "variant")}` : ""} will be back in the products list and on the POS, with the same prices and stock.` }
    },
    async apply(row, saved, ctx) {
      await bringBack(row, saved, ctx)
      for (const { id, ...before } of saved.variants || []) {
        await Product.update({ ...before, deleted_at: null }, { where: { id, parent_product_id: row.id }, transaction: ctx.transaction })
      }
      await productsChanged(row, row.id, ctx.transaction)
    },
  },
  variant: {
    async plan(row, saved, ctx) {
      const blocked = await missing(Product, [row.parent_product_id], ctx, "title")
      return blocked ? { blocked } : { effect: "The variant will be back on its product, with the same prices and stock." }
    },
    async apply(row, saved, ctx) {
      await bringBack(row, { before: { is_active: true, is_pos_visible: true, ...saved.before } }, ctx)
      await productsChanged(row, row.parent_product_id, ctx.transaction)
    },
  },
  category: {
    plan(row, saved) {
      const count = (saved.children || []).length
      return { effect: `The category will be back in the list and on the POS${count ? `, with its ${many(count, "sub-category", "sub-categories")} under it again` : ""}.` }
    },
    async apply(row, saved, ctx) {
      await bringBack(row, saved, ctx)
      if (saved.children?.length) {
        // One that was put under another category since stays there.
        await Category.update({ parent_category_id: row.id }, { where: { id: { [Op.in]: saved.children }, parent_category_id: null }, paranoid: false, transaction: ctx.transaction })
      }
    },
  },
  tax: simple("The tax will be charged on new sales again, on the same products as before."),
  supplier: simple("The supplier will be back in the list, with its history."),
  customer: {
    async plan(row) {
      const debt = Number(row.remaining_debt || 0)
      return { effect: `The customer will be back in the list, with their history${debt > 0 ? ` and the ${(await moneyText(row.store_id))(debt)} they owe` : ""}.` }
    },
    apply: bringBack,
  },
  staff: {
    async plan(row, saved, ctx) {
      const blocked = await missing(Location, [row.location_id], ctx)
      return blocked ? { blocked } : { effect: "The staff member will be back in the list and can sign in again with the same email, password and PIN." }
    },
    apply: (row, saved, ctx) => bringBack(row, { before: { is_active: true, ...saved.before } }, ctx),
  },
  location: {
    async plan(row, saved, ctx) {
      const count = await Location.count({ where: { store_id: row.store_id, deleted_at: null }, transaction: ctx.transaction })
      try {
        await assertPlan(ctx.store, "max_locations", { count })
      } catch (err) {
        return { blocked: `${err.message}: delete another location or change the plan first` }
      }
      const staff = saved.staff?.length
        ? await User.count({ where: { id: { [Op.in]: saved.staff }, location_id: row.id, deleted_at: null, is_active: false }, transaction: ctx.transaction })
        : 0
      return {
        effect: "The location will be back in the list, with its history.",
        ...(staff ? { ask: { key: "with_staff", label: `Also switch on its ${many(staff, "staff account")} again` } } : {}),
      }
    },
    async apply(row, saved, ctx, plan) {
      await bringBack(row, { before: { is_active: true, ...saved.before } }, ctx)
      if (plan.ask && ctx.options.with_staff) {
        await User.update({ is_active: true }, { where: { id: { [Op.in]: saved.staff }, location_id: row.id, deleted_at: null }, transaction: ctx.transaction })
      }
    },
  },
  order_discount: { plan: () => ({ effect: "The discount will apply again." }), apply: discountsChanged("order", "discount_number") },
  bulk_discount: {
    async plan(row, saved, ctx) {
      const blocked = await missing(Product, [row.product_id], ctx, "title")
      return blocked ? { blocked } : { effect: "The bulk discount will apply again." }
    },
    apply: discountsChanged("bulk", "bulk_number"),
  },
  bundle_discount: {
    async plan(row, saved, ctx) {
      const where = { bundle_id: row.id }
      const lines = [
        ...(await BundleDiscountProduct.findAll({ where, attributes: ["product_id"], transaction: ctx.transaction })),
        ...(await BundleDiscountReward.findAll({ where, attributes: ["product_id"], transaction: ctx.transaction })),
      ]
      const blocked = await missing(Product, lines.map((line) => line.product_id), ctx, "title")
      return blocked ? { blocked } : { effect: "The bundle discount will apply again." }
    },
    apply: discountsChanged("bundle", "bundle_number"),
  },
  stock_movement: {
    async plan(row, saved, ctx) {
      const blocked = (await missing(Product, [row.product_id], ctx, "title")) || (await missing(Location, [row.location_id], ctx))
      if (blocked) return { blocked }
      const qty = Number(row.qty)
      const stock = await ProductStock.findOne({ where: { location_id: row.location_id, product_id: row.product_id }, transaction: ctx.transaction })
      const have = Number(stock?.qty || 0)
      if (have + qty < 0) return { blocked: `Only ${have} left in stock, and this movement takes ${-qty} out` }
      const lowest = qty < 0 ? await lowestSince(row, ctx.transaction) : null
      if (lowest != null && lowest + qty < 0) return { blocked: `The stock was down to ${lowest} after this movement, so taking ${-qty} more out then is not possible` }
      return { effect: qty > 0 ? `${qty} will be added to the stock again (${have} → ${have + qty}).` : `${-qty} will be taken off the stock again (${have} → ${have + qty}).` }
    },
    apply: (row, saved, { transaction }) => restoreMovement(row, saved, transaction),
  },
  stock_transfer: {
    async plan(row, saved, ctx) {
      const items = await StockTransferItem.findAll({ where: { transfer_id: row.id }, attributes: ["to_location_id"], transaction: ctx.transaction })
      const blocked = await missing(Location, [row.from_location_id, ...items.map((item) => item.to_location_id)], ctx)
      if (blocked) return { blocked }
      const needs = await restoreNeeds(row, saved, ctx.transaction)
      const wanted = new Map()
      for (const need of needs) {
        if (need.gone) return { blocked: first(need.title) }
        const total = (wanted.get(need.line.product_id) || 0) + need.qty
        wanted.set(need.line.product_id, total)
        if (total > need.have) return { blocked: `Only ${need.have} of ${need.title} left at the location it leaves from, and ${total} are needed` }
      }
      if (!needs.length) return { needs, effect: "The transfer will be back in the list. No stock moves." }
      const from = await Location.findByPk(row.from_location_id, { attributes: ["name"], transaction: ctx.transaction })
      return { needs, effect: `The transfer will be on the way again, and its stock leaves ${from.name}: ${needs.map((need) => `${need.qty} ${need.title}`).join(", ")}.` }
    },
    apply: (row, saved, { actor, transaction }, plan) => restoreTransfer(row, plan.needs, actor, transaction),
  },
  cash_movement: {
    async plan(row) {
      const amount = (await moneyText(row.store_id))(row.amount)
      if (!row.batch_id) return { effect: `The ${amount} will count in the cash history again.` }
      const batch = await RegisterSession.findOne({ where: { id: row.batch_id }, attributes: ["session_number", "deleted_at"], paranoid: false })
      if (!batch || batch.deleted_at) return { blocked: first(batch ? `Its batch #${batch.session_number}` : "Its batch") }
      return { effect: `${amount} will be ${row.type === "pay_in" ? "added to" : "taken from"} the expected cash of batch #${batch.session_number} again.` }
    },
    async apply(row, saved, ctx) {
      await bringBack(row, saved, ctx)
      await applySessionCash(row.batch_id, { type: row.type, amount: row.amount }, { transaction: ctx.transaction })
    },
  },
  batch: {
    async plan(row, saved, ctx) {
      if (row.status === "open" && row.device_id) {
        const other = await RegisterSession.findOne({ where: { store_id: row.store_id, device_id: row.device_id, status: "open" }, attributes: ["session_number"], transaction: ctx.transaction })
        if (other) return { blocked: `Its counter has another open batch now (#${other.session_number}): close that one first` }
      }
      return { effect: `The batch will be back in the list with its figures${row.status === "open" ? ", still open" : ""}.` }
    },
    apply: bringBack,
  },
  staff_session: {
    async plan(row, saved, ctx) {
      if (row.status === "clock_in") {
        const other = await StaffSession.findOne({ where: { store_id: row.store_id, user_id: row.user_id, status: "clock_in" }, attributes: ["session_number"], transaction: ctx.transaction })
        if (other) return { blocked: `This person is clocked in again since (session #${other.session_number}): clock them out first` }
      }
      return { effect: `The session will be back in the list${row.status === "clock_in" ? ", and the person clocked in" : ""}.` }
    },
    apply: bringBack,
  },
}
