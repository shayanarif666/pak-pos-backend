import { apiResponse } from "../../shared/utils/apiResponse.js"
import { asyncHandler } from "../../shared/utils/asyncHandler.js"
import { getStoreForManager } from "../stores/store.service.js"
import { bulkStatus, extractBulkItems, posBulkResponse, runBulkOnce, withLocalIds } from "../../shared/utils/bulk.util.js"
import { parseCreateCustomer, parsePatchCustomer } from "./customer.validation.js"
import { Customer } from "./customer.model.js"
import { Location } from "../locations/location.model.js"
import { bulkUpdateResponse, optionalUuidOfNumber, runBulkUpdate } from "../../shared/utils/bulkUpdate.util.js"
import * as customerService from "./customer.service.js"
import { posCustomer } from "../pos/posResponses.js"
import * as posHistory from "../pos/posHistory.service.js"
import { posShape } from "../../shared/utils/posShape.js"
import { softDelete } from "../trash/softDelete.js"

export const list = asyncHandler(async (req, res) => {
  if (posShape(req)) return posHistory.sendPage(res, await posHistory.customers(req))
  const data = await customerService.listCustomers(req.storeId, req.query)
  return apiResponse(res, 200, "OK", data)
})

export const getOne = asyncHandler(async (req, res) => {
  const data = await customerService.getCustomerView(req.storeId, req.params.id)
  return apiResponse(res, 200, "OK", data)
})

export const create = asyncHandler(async (req, res) => {
  const store = await getStoreForManager(req.storeId)
  const data = await customerService.createCustomer(store, req.body)
  if (posShape(req)) {
    // Its number is the customer_id an udhaar order sends.
    return apiResponse(res, 201, "Customer Successfully Created", posCustomer(data))
  }
  return apiResponse(res, 201, "Customer created", data)
})

export const createBulk = asyncHandler(async (req, res) => {
  const store = await getStoreForManager(req.storeId)
  const { local_ids, ...data } = await runBulkOnce(extractBulkItems(req.body), {
    storeId: req.storeId,
    kind: "customer",
    create: (item) => customerService.createCustomer(store, parseCreateCustomer(item)),
    reload: (saved) => customerService.getCustomerView(req.storeId, saved.id),
  })
  if (posShape(req)) {
    return posBulkResponse(res, data, "Customers Successfully Created", withLocalIds(data.created.map(posCustomer), local_ids))
  }
  return apiResponse(res, bulkStatus(data), "Bulk customers processed", data)
})

export const patch = asyncHandler(async (req, res) => {
  const data = await customerService.updateCustomer(
    req.storeId,
    req.params.id,
    req.body,
    req.user
  )
  return apiResponse(res, 200, "Customer updated", data)
})

export const listCredit = asyncHandler(async (req, res) => {
  const data = await customerService.listCredit(req.storeId, req.params.id)
  return apiResponse(res, 200, "OK", data)
})

export const addCredit = asyncHandler(async (req, res) => {
  const data = await customerService.addCreditEntry(
    req.storeId,
    req.params.id,
    req.body,
    req.user
  )
  return apiResponse(res, 201, "Credit entry recorded", data)
})

/**
 * PATCH /customers/bulk (POS offline sync) — items[] = [{ id (customer number), ...fields }]:
 * name, email, phone, location_id, debt_notes, is_active.
 */
export const patchBulk = asyncHandler(async (req, res) => {
  const data = await runBulkUpdate(req.body, {
    model: Customer,
    column: "customer_number",
    label: "Customer",
    storeId: req.storeId,
    handler: async (uuid, fields) => {
      const location = await optionalUuidOfNumber(Location, "location_id_int", req.storeId, fields.location_id, "Location")
      const input = location === undefined ? fields : { ...fields, location_id: location }
      return customerService.updateCustomer(req.storeId, uuid, parsePatchCustomer(input), req.user)
    },
  })
  const rows = posShape(req) ? data.created.map(posCustomer) : data.created
  return bulkUpdateResponse(res, data, "Customers Updated", rows)
})

/** DELETE /customers/:id (customer number or UUID) — soft delete. */
export const remove = softDelete("customer", async (req, res) => {
  const data = await customerService.deleteCustomer(req.storeId, req.params.id)
  return apiResponse(res, 200, "Customer deleted", data)
})
