import { apiResponse } from "../../shared/utils/apiResponse.js"
import { asyncHandler } from "../../shared/utils/asyncHandler.js"
import { extractBulkItems, posBulkResponse, runBulkOnce, withLocalIds } from "../../shared/utils/bulk.util.js"
import { getStoreForManager } from "../stores/store.service.js"
import * as posHistory from "../pos/posHistory.service.js"
import { parseCustomerPayment } from "./customerPayment.validation.js"
import * as paymentService from "./customerPayment.service.js"

/** POST /customers/payments/bulk — { storeId, locationId?, staffId?, deviceId?, batchId?, items: [...] }; each saved on its own, once per local_id. */
export const createBulk = asyncHandler(async (req, res) => {
  const store = await getStoreForManager(req.storeId)
  const device = req.body?.deviceId ?? req.body?.device_id
  const { local_ids, ...data } = await runBulkOnce(extractBulkItems(req.body), {
    storeId: req.storeId,
    kind: "customer_payment",
    create: (item) => {
      const own = item?.device_id ?? item?.deviceId
      return paymentService.createPayment(
        store,
        req.user,
        // The request's location (set by requestScope) and the device sent once on top.
        parseCustomerPayment({ ...item, location_id: req.body.location_id || null, device_id: own ?? device })
      )
    },
    // Its own store, any location: the till that sent it may ask again after a move.
    reload: (saved) => paymentService.paymentView({ store_id: req.storeId }, saved.id),
  })
  return posBulkResponse(res, data, "Payments Successfully Created", withLocalIds(data.created, local_ids))
})

/** GET /customers/payments — a page of payments, with the summary of every matching one. */
export const list = asyncHandler(async (req, res) => {
  const result = await posHistory.customerPayments(req)
  return res.status(200).json({ success: true, message: "OK", data: result.rows, pagination: result.pagination, summary: result.summary })
})

export const getOne = asyncHandler(async (req, res) => {
  return apiResponse(res, 200, "Payment", await paymentService.paymentView(req.user, String(req.params.id).trim()))
})

/** DELETE /customers/payments/:id — cancels it; reason (optional) is kept with the reversal. */
export const cancel = asyncHandler(async (req, res) => {
  const reason = [req.body?.reason, req.body?.reason_note].find((value) => typeof value === "string" && value.trim())
  return apiResponse(res, 200, "Payment Cancelled", await paymentService.cancelPayment(req.user, String(req.params.id).trim(), reason?.trim().slice(0, 500) || null))
})
