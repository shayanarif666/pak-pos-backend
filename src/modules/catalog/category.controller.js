import { apiResponse } from "../../shared/utils/apiResponse.js"
import { asyncHandler } from "../../shared/utils/asyncHandler.js"
import { getStoreForManager } from "../stores/store.service.js"
import { bulkStatus, posBulkResponse, extractBulkItems, runBulkOnce, withLocalIds } from "../../shared/utils/bulk.util.js"
import {
  parseCategoryLocations,
  parseCreateCategory,
  parsePatchCategory,
} from "./category.validation.js"
import { Category } from "./category.model.js"
import { AppError } from "../../shared/errors/AppError.js"
import {
  bulkUpdateResponse,
  optionalUuidOfNumber,
  requireBoolean,
  runBulkUpdate,
} from "../../shared/utils/bulkUpdate.util.js"
import { posCategories, posCategory } from "../pos/posResponses.js"
import * as categoryService from "./category.service.js"
import { getCategoryDetail } from "./product.service.js"
import * as posHistory from "../pos/posHistory.service.js"
import { posShape } from "../../shared/utils/posShape.js"
import { catalogActor, staffRefFrom } from "../../shared/utils/staff.util.js"
import { softDelete } from "../trash/softDelete.js"

export const list = asyncHandler(async (req, res) => {
  if (posShape(req)) return posHistory.sendPage(res, await posHistory.categories(req))
  const rows = await categoryService.listCategories(req.storeId, req.user, req.query)
  return apiResponse(res, 200, "OK", rows)
})

export const getOne = asyncHandler(async (req, res) => {
  // Dashboard: the category with its products and totals (:id = UUID or category number).
  if (!posShape(req)) {
    return apiResponse(res, 200, "OK", await getCategoryDetail(req.user, req.params.id, req.query))
  }
  const data = await categoryService.getCategoryView(req.storeId, req.params.id, req.user)
  return apiResponse(res, 200, "OK", data)
})

export const create = asyncHandler(async (req, res) => {
  const store = await getStoreForManager(req.storeId)
  // staff_id: the PIN-picked staff member adding it (a cashier's category is sold at their location).
  const category = await categoryService.createCategory(store, req.body, await catalogActor(req, req.staffRef))
  if (posShape(req)) {
    // Every field, with short numbers (id = category_number) — the POS stores the row as is.
    return apiResponse(res, 201, "Categories Created", await posCategory(category))
  }
  return apiResponse(res, 201, "Category created", category)
})

export const createBulk = asyncHandler(async (req, res) => {
  const store = await getStoreForManager(req.storeId)
  const { local_ids, ...data } = await runBulkOnce(extractBulkItems(req.body), {
    storeId: req.storeId,
    kind: "category",
    create: async (item) => {
      const actor = await catalogActor(req, staffRefFrom(item) || staffRefFrom(req.body))
      return categoryService.createCategory(store, parseCreateCategory(item), actor)
    },
    reload: (saved) => categoryService.getCategoryView(req.storeId, saved.id),
  })
  if (posShape(req)) {
    const created = await posCategories(data.created)
    return posBulkResponse(res, data, "Categories Created", withLocalIds(created, local_ids))
  }
  return apiResponse(res, bulkStatus(data), "Bulk categories processed", data)
})

export const patch = asyncHandler(async (req, res) => {
  const category = await categoryService.updateCategory(
    req.storeId,
    req.params.id,
    req.body,
    req.user
  )
  return apiResponse(res, 200, "Category updated", category)
})

/** PATCH /categories/locations — { category_ids, location_scope, location_ids }: where they are sold. */
export const patchLocations = asyncHandler(async (req, res) => {
  const { category_ids, ...scope } = parseCategoryLocations(req.body)
  const rows = await categoryService.updateCategoryLocations(req.storeId, category_ids, scope)
  const data = posShape(req) ? await posCategories(rows) : rows
  return apiResponse(res, 200, "Category Locations Updated", data)
})

export const remove = softDelete("category", async (req, res) => {
  await categoryService.deleteCategory(req.storeId, req.params.id)
  return apiResponse(res, 200, "Category deleted", null)
})

// ---- Bulk updates (POS offline sync): items[] = [{ id (category number), ...fields }] ----

function bulkCategoryUpdate(parse, message) {
  return asyncHandler(async (req, res) => {
    const data = await runBulkUpdate(req.body, {
      model: Category,
      column: "category_number",
      label: "Category",
      storeId: req.storeId,
      handler: async (uuid, fields) => {
        const parent = await optionalUuidOfNumber(
          Category,
          "category_number",
          req.storeId,
          fields.parent_category_id,
          "Parent category"
        )
        const input = parent === undefined ? fields : { ...fields, parent_category_id: parent }
        return categoryService.updateCategory(req.storeId, uuid, parse(input), req.user)
      },
    })
    const rows = posShape(req) ? await posCategories(data.created) : data.created
    return bulkUpdateResponse(res, data, message, rows)
  })
}

/** PATCH /categories/bulk — any category field, as in create (only what is sent changes). */
export const patchBulk = bulkCategoryUpdate((fields) => {
  const patch = parsePatchCategory(fields)
  if (!Object.keys(patch).length) throw new AppError("No fields to update", 400)
  return patch
}, "Categories Updated")

/** PATCH /categories/bulk/status — { id, is_active }. */
export const patchBulkStatus = bulkCategoryUpdate(
  (fields) => ({ is_active: requireBoolean(fields, "is_active") }),
  "Category Status Updated"
)
