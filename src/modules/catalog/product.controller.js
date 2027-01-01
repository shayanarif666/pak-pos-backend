import { apiResponse } from "../../shared/utils/apiResponse.js"
import { catalogActor, resolveStaff, staffRefFrom } from "../../shared/utils/staff.util.js"
import { deviceUidOf } from "../../shared/utils/trace.util.js"
import { changesBy } from "../../realtime/requestContext.js"
import { productHistory } from "./productHistory.service.js"
import { asyncHandler } from "../../shared/utils/asyncHandler.js"
import { getStoreForManager } from "../stores/store.service.js"
import { bulkStatus, posBulkResponse, extractBulkItems, runBulkOnce, withLocalIds } from "../../shared/utils/bulk.util.js"
import { parseCreateProduct, parsePatchProduct, parseWeightPatch } from "./product.validation.js"
import { Product } from "./product.model.js"
import { Category } from "./category.model.js"
import { parseCatalogVisibility } from "../../db/channelVisibility.js"
import { AppError } from "../../shared/errors/AppError.js"
import {
  bulkUpdateResponse,
  pickFields,
  requireBoolean,
  runBulkUpdate,
  uuidOfNumber,
} from "../../shared/utils/bulkUpdate.util.js"
import { posProduct, posProducts } from "../pos/posResponses.js"
import * as productService from "./product.service.js"
import { uploadImageBuffer } from "../../shared/utils/cloudinary.util.js"
import * as posHistory from "../pos/posHistory.service.js"
import { listStockRows, stockTotals } from "./stockList.service.js"
import { posShape } from "../../shared/utils/posShape.js"
import { NotFoundError } from "../../shared/errors/NotFoundError.js"
import { searchProducts } from "./productSearch.service.js"
import { softDelete } from "../trash/softDelete.js"

export const list = asyncHandler(async (req, res) => {
  if (posShape(req)) return posHistory.sendPage(res, await posHistory.products(req))
  // A variant is listed inside its product (variants[] with their own stock).
  const data = await productService.listProducts(req.user, req.query, { parentsOnly: true })
  return apiResponse(res, 200, "OK", data)
})

// Fields a product with variants leaves out of its POS detail (each variant carries its own).
const PARENT_ONLY_VARIANT_FIELDS = [
  "cost_price", "selling_price", "is_pack_product", "pack_size", "pack_cost_price", "pack_selling_price",
  "sell_loose", "is_weight_based", "has_bulk_discount", "total_price_each_unit", "total_pack_price",
]

export const getOne = asyncHandler(async (req, res) => {
  const pos = posShape(req)
  const data = await productService.getProductView(req.user, req.params.id, req.query, { withSummary: !pos })
  if (!pos) return apiResponse(res, 200, "OK", data)
  // The product as GET /products gives it: its information only, no stock (that is GET /products/stock).
  const [row] = await posProducts([data])
  if (data.has_variants) {
    // Prices and pack belong to each variant: the product itself is not sold.
    for (const key of PARENT_ONLY_VARIANT_FIELDS) delete row[key]
  }
  return apiResponse(res, 200, "OK", row)
})

/** GET /products/search — the dashboard product picker: ?q (name, SKU or barcode), page, limit. */
export const search = asyncHandler(async (req, res) => {
  return posHistory.sendPage(res, await searchProducts(req.user, req.query))
})

/**
 * GET /products/variants/:id — one variant (dashboard: the variant detail page). :id = the variant's
 * number inside its product with ?product_id (product number or UUID), or the variant's UUID alone.
 * Reply: the variant as GET /products/:id lists it, its product { id, title, sku, image, category, unit },
 * total_qty and its stock per location with the lots.
 */
export const getVariant = asyncHandler(async (req, res) => {
  const ref = String(req.params.id ?? "").trim()
  let productRef = String(req.query.product_id ?? req.query.productId ?? "").trim()
  let variantNumber = /^[0-9]+$/.test(ref) ? Number(ref) : null
  if (variantNumber === null) {
    // A variant UUID: its own row gives the product and the number.
    const own = await Product.findOne({ where: { id: ref, store_id: req.user.store_id, deleted_at: null }, attributes: ["parent_product_id", "variant_number"] })
    if (!own?.parent_product_id) throw new NotFoundError("Variant not found")
    productRef = own.parent_product_id
    variantNumber = own.variant_number
  }
  if (!productRef) throw new AppError("product_id is required (the product number or UUID)", 400)
  const view = await productService.getProductView(req.user, productRef, req.query, { withSummary: false })
  const [product] = await posProducts([view])
  const variant = (product.variants || []).find((row) => Number(row.id) === variantNumber)
  if (!variant) throw new NotFoundError("Variant not found")

  // Its stock per location (with lots), as GET /products/stock gives it.
  const scope = await posHistory.scopeOf(req)
  const { rows } = await listStockRows({ ...scope, location_ids: await posHistory.locationIdsOf(scope, req.query) }, {})
  const stockOf = rows.find((row) => row.product.id === product.id)?.product.variants?.find((row) => Number(row.id) === variantNumber)

  return apiResponse(res, 200, "OK", {
    ...variant,
    product: { id: product.id, title: product.title, sku: product.sku, image: product.image || null, category: product.category || null, unit: product.unit },
    total_qty: stockOf?.total_qty ?? 0,
    stock: stockOf?.stock || [],
  })
})

/** GET /products/:id/history — every create, edit and delete of the product and its variants, newest first. */
export const getHistory = asyncHandler(async (req, res) => posHistory.sendPage(res, await productHistory(req)))

export const create = asyncHandler(async (req, res) => {
  const store = await getStoreForManager(req.storeId)
  // staff_id: the PIN-picked staff member adding it (a cashier's product is sold at their location).
  const actor = await catalogActor(req, req.staffRef)
  changesBy({ user_id: actor.id, device_uid: req.deviceUid || null })
  const product = await productService.createProduct(store, req.body, actor)
  if (posShape(req)) {
    // Every field, with short numbers (id = product_number, category_id = category_number).
    return apiResponse(res, 201, "Products Created", await posProduct(product))
  }
  return apiResponse(res, 201, "Product created", product)
})

/** POS rows keep what the save could not do with the stock sent (stock_warnings). */
const withStockWarnings = (rows, saved) => rows.map((row, index) => (saved[index]?.stock_warnings ? { ...row, stock_warnings: saved[index].stock_warnings } : row))

export const createBulk = asyncHandler(async (req, res) => {
  const store = await getStoreForManager(req.storeId)
  const { local_ids, ...data } = await runBulkOnce(extractBulkItems(req.body), {
    storeId: req.storeId,
    kind: "product",
    create: async (item) => {
      const actor = await catalogActor(req, staffRefFrom(item) || staffRefFrom(req.body))
      changesBy({ user_id: actor.id, device_uid: deviceUidOf(item, req.body) })
      return productService.createProduct(store, parseCreateProduct(item), actor)
    },
    reload: async (saved) => productService.getProductView(await catalogActor(req, null), saved.id, {}, { withSummary: false }),
  })
  if (posShape(req)) {
    const created = withStockWarnings(await posProducts(data.created), data.created)
    return posBulkResponse(res, data, "Products Created", withLocalIds(created, local_ids))
  }
  return apiResponse(res, bulkStatus(data), "Bulk products processed", data)
})

export const patch = asyncHandler(async (req, res) => {
  const product = await productService.updateProduct(
    req.storeId,
    req.params.id,
    req.body,
    req.user
  )
  return apiResponse(res, 200, "Product updated", product)
})

export const remove = softDelete("product", async (req, res) => {
  const product = await productService.deleteProduct(req.storeId, req.params.id)
  return apiResponse(res, 200, "Product deleted", product)
})

// ---- Product image (one per product): upload, read, remove ----

/** POST /products/image (productId + image file) or POST /products/:id/image (image file). */
export const uploadImage = asyncHandler(async (req, res) => {
  const ref = req.params.id ?? req.body?.productId ?? req.body?.product_id
  if (!req.file) throw new AppError("Send the image file in the image field", 400)
  // Check the product first, so a wrong id never uploads a file.
  await productService.getProductByRef(req.storeId, ref)
  const result = await uploadImageBuffer(req.file.buffer, {
    folder: `pak-pos/${req.storeId}/products`,
    filename: req.file.originalname,
  })
  const data = await productService.setProductImage(req.storeId, ref, result.secure_url)
  return apiResponse(res, 200, "Product Image Uploaded", data)
})

/**
 * POST /products/variant-image (productId + variantId + image file) or
 * POST /products/:id/variants/:variantId/image (image file).
 */
export const uploadVariantImage = asyncHandler(async (req, res) => {
  const productRef = req.params.id ?? req.body?.productId ?? req.body?.product_id
  const variantRef = req.params.variantId ?? req.body?.variantId ?? req.body?.variant_id
  if (!req.file) throw new AppError("Send the image file in the image field", 400)
  // Check the variant first, so a wrong id never uploads a file.
  await productService.getVariantByRef(req.storeId, productRef, variantRef)
  const result = await uploadImageBuffer(req.file.buffer, {
    folder: `pak-pos/${req.storeId}/products`,
    filename: req.file.originalname,
  })
  const data = await productService.setVariantImage(req.storeId, productRef, variantRef, result.secure_url)
  return apiResponse(res, 200, "Variant Image Uploaded", data)
})

/** DELETE /products/:id/variants/:variantId — soft delete of one variant (history stays). */
export const removeVariant = softDelete(
  "variant",
  async (req, res) => {
    const product = await productService.deleteVariant(req.storeId, req.params.id, req.params.variantId)
    return apiResponse(res, 200, "Variant deleted", product)
  },
  // The reply is the product, which is not deleted.
  { withDate: false }
)

export const removeVariantImage = asyncHandler(async (req, res) => {
  const data = await productService.setVariantImage(req.storeId, req.params.id, req.params.variantId, null)
  return apiResponse(res, 200, "Variant Image Removed", data)
})

export const getImage = asyncHandler(async (req, res) => {
  return apiResponse(res, 200, "OK", await productService.getProductImage(req.storeId, req.params.id))
})

export const removeImage = asyncHandler(async (req, res) => {
  return apiResponse(res, 200, "Product Image Removed", await productService.setProductImage(req.storeId, req.params.id, null))
})

export const listWeight = asyncHandler(async (req, res) => {
  if (posShape(req)) return posHistory.sendPage(res, await posHistory.weightList(req))
  const data = await productService.listWeightProducts(req.storeId)
  return apiResponse(res, 200, "OK", data)
})

export const patchWeight = asyncHandler(async (req, res) => {
  const data = await productService.patchWeight(req.storeId, req.params.id, req.body)
  return apiResponse(res, 200, "Weight setting updated", data)
})

/** GET /products/stock: the stock of every product / variant at every location, lots inside (see stockList.service.js). */
export const listStock = asyncHandler(async (req, res) => {
  const scope = await posHistory.scopeOf(req)
  // ids: only these products' stock (product numbers) — every row of them on one page.
  const numbers = posHistory.idsParam(req.query)
  // locations (store admin: a list), from / to (the product's created date) go with the scope.
  const { rows, total } = await listStockRows({ ...scope, product_numbers: numbers, location_ids: await posHistory.locationIdsOf(scope, req.query), window: posHistory.dateWindow(req.query) }, req.query)
  const { page, limit, offset } = numbers ? { page: 1, limit: Math.max(1, total), offset: 0 } : posHistory.pageOf(req.query)
  return posHistory.sendPage(res, {
    rows: rows.slice(offset, offset + limit),
    pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) },
    // with=summary: the dashboard's cards (how many products are low or out).
    totals: posHistory.wantsSummary(req.query) ? stockTotals(rows) : null,
  })
})

export const listExpiry = asyncHandler(async (req, res) => {
  if (posShape(req)) return posHistory.sendPage(res, await posHistory.expiryList(req))
  // A manager sees their own location; a store admin every location (or ?location_id=).
  const locationId =
    req.user.role === "store_admin" ? req.query.location_id || null : req.auth?.location_id || req.user.location_id
  // all=1: lots without an expiry date too (the whole stock, lot by lot).
  const all = ["1", "true"].includes(String(req.query.all || ""))
  const data = await productService.listExpiryProducts(req.storeId, locationId, { all })
  return apiResponse(res, 200, "OK", data)
})

export const listBulkTiers = asyncHandler(async (req, res) => {
  const data = await productService.listBulkTiers(req.storeId, req.params.id)
  return apiResponse(res, 200, "OK", data)
})

export const putBulkTiers = asyncHandler(async (req, res) => {
  const data = await productService.replaceBulkTiers(
    req.storeId,
    req.params.id,
    req.body.tiers
  )
  return apiResponse(res, 200, "Bulk tiers saved", data)
})

// ---- Bulk updates (POS offline sync): items[] = [{ id (product number), ...fields }] ----

async function withCategoryRef(storeId, fields) {
  if (fields.category_id === undefined) return fields
  return {
    ...fields,
    category_id: await uuidOfNumber(Category, "category_number", storeId, fields.category_id, "Category"),
  }
}

function bulkProductUpdate(parse, message) {
  return asyncHandler(async (req, res) => {
    const data = await runBulkUpdate(req.body, {
      model: Product,
      column: "product_number",
      label: "Product",
      storeId: req.storeId,
      handler: async (uuid, fields) => {
        // staffId / device_uid (on the item or next to items[]): who changed it and on which till. What may be
        // changed still follows the signed-in user.
        const user = req.user?.get ? req.user.get({ plain: true }) : req.user
        const staff = await resolveStaff(req.storeId, staffRefFrom(fields) || staffRefFrom(req.body), user)
        changesBy({ user_id: staff.id, device_uid: deviceUidOf(fields, req.body) })
        return productService.updateProduct(req.storeId, uuid, parse(await withCategoryRef(req.storeId, fields)), { ...user, id: staff.id, name: staff.name })
      },
    })
    const rows = posShape(req) ? withStockWarnings(await posProducts(data.created), data.created) : data.created
    return bulkUpdateResponse(res, data, message, rows)
  })
}

const PRICE_FIELDS = ["selling_price", "cost_price", "pack_selling_price", "pack_cost_price"]

/** PATCH /products/bulk — any product field, as in create (only what is sent changes). */
export const patchBulk = bulkProductUpdate((fields) => {
  const patch = parsePatchProduct(fields)
  if (!Object.keys(patch).length) throw new AppError("No fields to update", 400)
  return patch
}, "Products Updated")

/** PATCH /products/bulk/weight — { id, is_weight_based }. */
export const patchBulkWeight = bulkProductUpdate(parseWeightPatch, "Weight Settings Updated")

/** PATCH /products/bulk/price — { id, selling_price?, cost_price?, pack_selling_price?, pack_cost_price? }. */
export const patchBulkPrice = bulkProductUpdate(
  (fields) => pickFields(parsePatchProduct(fields), PRICE_FIELDS, "price"),
  "Prices Updated"
)

/** PATCH /products/bulk/status — { id, is_active }: false hides it from sale, the record stays. */
export const patchBulkStatus = bulkProductUpdate(
  (fields) => ({ is_active: requireBoolean(fields, "is_active") }),
  "Product Status Updated"
)

/** PATCH /products/bulk/visibility — { id, is_pos_visible?, is_web_visible? }. */
export const patchBulkVisibility = bulkProductUpdate((fields) => {
  const visibility = parseCatalogVisibility(fields, { patch: true })
  if (!Object.keys(visibility).length) {
    throw new AppError("visibility: send is_pos_visible and / or is_web_visible", 400)
  }
  return visibility
}, "Product Visibility Updated")
