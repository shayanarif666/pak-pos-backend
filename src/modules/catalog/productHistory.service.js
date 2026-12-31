import { Op, literal } from "sequelize"
import { NotFoundError } from "../../shared/errors/NotFoundError.js"
import { AuditLog } from "../audit/auditLog.model.js"
import { idOf, pageOf } from "../pos/posHistory.service.js"
import { Refs } from "../pos/posResponses.js"
import { Product } from "./product.model.js"

const parse = (value) => {
  if (typeof value !== "string") return value && typeof value === "object" ? value : null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

/**
 * Who changed a product, on which till, when and what: a page of
 * { id, action, variant, staff, device_uid, changes: [{ field, before, after }], note, created_at }.
 * It is read from the audit logs (one entry per create, edit and delete); a price or tax of a variant
 * is an entry of that variant (variant = its number and name).
 */
export async function productHistory(req) {
  const store_id = req.storeId
  const id = await idOf(Product, "product_number", store_id, req.params.id, "Product")
  const product = await Product.findOne({ where: { id, store_id }, attributes: ["id"] })
  if (!product) throw new NotFoundError("Product not found")
  const variants = await Product.findAll({ where: { store_id, parent_product_id: product.id }, attributes: ["id", "variant_number", "variant_name"], paranoid: false })
  const variantOf = new Map(variants.map((row) => [row.id, { id: row.variant_number, name: row.variant_name }]))

  const page = pageOf(req.query)
  const { rows, count } = await AuditLog.findAndCountAll({
    where: { store_id, entity_type: "products", entity_id: { [Op.in]: [product.id, ...variantOf.keys()] } },
    // Saved in the same second: the create is the oldest.
    order: [["created_at", "DESC"], [literal("action = 'create'"), "ASC"], ["id", "ASC"]],
    limit: page.limit,
    offset: page.offset,
  })
  const refs = await new Refs().loadAll({ user: rows.map((row) => row.user_id) })
  return {
    rows: rows.map((row) => {
      const before = parse(row.before_data) || {}
      const after = parse(row.after_data) || {}
      return {
        id: row.id,
        action: row.action,
        variant: variantOf.get(row.entity_id) || null,
        staff: refs.staff(row.user_id),
        device_uid: row.device_uid || null,
        changes: [...new Set([...Object.keys(before), ...Object.keys(after)])].map((field) => ({ field, before: before[field] ?? null, after: after[field] ?? null })),
        note: row.note || null,
        created_at: row.created_at,
      }
    }),
    pagination: { page: page.page, limit: page.limit, total: count, total_pages: Math.max(1, Math.ceil(count / page.limit)) },
  }
}
