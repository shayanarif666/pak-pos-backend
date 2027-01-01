import { apiResponse } from "../../shared/utils/apiResponse.js"
import { asyncHandler } from "../../shared/utils/asyncHandler.js"
import { getStoreForManager } from "../stores/store.service.js"
import { bulkStatus, extractBulkItems, posBulkResponse, runBulkOnce, withLocalIds } from "../../shared/utils/bulk.util.js"
import { parseCreateSupplier, parsePatchSupplier } from "./supplier.validation.js"
import { Supplier } from "./supplier.model.js"
import { bulkUpdateResponse, runBulkUpdate } from "../../shared/utils/bulkUpdate.util.js"
import * as supplierService from "./supplier.service.js"
import { posSupplier } from "../pos/posResponses.js"
import * as posHistory from "../pos/posHistory.service.js"
import { posShape } from "../../shared/utils/posShape.js"
import { softDelete } from "../trash/softDelete.js"

export const list = asyncHandler(async (req, res) => {
  if (posShape(req)) return posHistory.sendPage(res, await posHistory.suppliers(req))
  const data = await supplierService.listSuppliers(req.storeId, req.user, req.query)
  return apiResponse(res, 200, "OK", data)
})

export const getOne = asyncHandler(async (req, res) => {
  const data = await supplierService.getSupplierView(req.storeId, req.params.id, req.user)
  return apiResponse(res, 200, "OK", data)
})

export const create = asyncHandler(async (req, res) => {
  const store = await getStoreForManager(req.storeId)
  const data = await supplierService.createSupplier(store, req.body, req.user)
  if (posShape(req)) {
    return apiResponse(res, 201, "Supplier Created", posSupplier(data))
  }
  return apiResponse(res, 201, "Supplier created", data)
})

export const createBulk = asyncHandler(async (req, res) => {
  const store = await getStoreForManager(req.storeId)
  const { local_ids, ...data } = await runBulkOnce(extractBulkItems(req.body), {
    storeId: req.storeId,
    kind: "supplier",
    create: (item) => supplierService.createSupplier(store, parseCreateSupplier(item), req.user),
    reload: (saved) => supplierService.getSupplierView(req.storeId, saved.id),
  })
  if (posShape(req)) {
    return posBulkResponse(res, data, "Supplier Created", withLocalIds(data.created.map(posSupplier), local_ids))
  }
  return apiResponse(res, bulkStatus(data), "Bulk suppliers processed", data)
})

export const patch = asyncHandler(async (req, res) => {
  const data = await supplierService.updateSupplier(
    req.storeId,
    req.params.id,
    req.body,
    req.user
  )
  return apiResponse(res, 200, "Supplier updated", data)
})

export const remove = softDelete("supplier", async (req, res) => {
  const data = await supplierService.deleteSupplier(req.storeId, req.params.id, req.user)
  return apiResponse(res, 200, "Supplier deleted", data)
})

/**
 * PATCH /suppliers/bulk (POS offline sync) — items[] = [{ id (supplier number), ...fields }]:
 * name, phone, email, address, payment_terms, is_active, location_scope / location_ids.
 */
export const patchBulk = asyncHandler(async (req, res) => {
  const data = await runBulkUpdate(req.body, {
    model: Supplier,
    column: "supplier_number",
    label: "Supplier",
    storeId: req.storeId,
    handler: (uuid, fields) => supplierService.updateSupplier(req.storeId, uuid, parsePatchSupplier(fields), req.user),
  })
  const rows = posShape(req) ? data.created.map(posSupplier) : data.created
  return bulkUpdateResponse(res, data, "Suppliers Updated", rows)
})
