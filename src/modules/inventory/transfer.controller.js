import { apiResponse } from "../../shared/utils/apiResponse.js"
import { asyncHandler } from "../../shared/utils/asyncHandler.js"
import * as service from "./transfer.service.js"
import { retryOnDeadlock } from "../../db/sequelize.js"
import { resolveStaff } from "../../shared/utils/staff.util.js"
import { posTransfer, posTransfers } from "../pos/posResponses.js"
import { bulkStatus, posBulkResponse, extractBulkItems, runBulkOnce, withLocalIds } from "../../shared/utils/bulk.util.js"
import { parseCreateTransfer, parsePatchTransfer, parseReceive } from "./transfer.validation.js"
import * as posHistory from "../pos/posHistory.service.js"
import { StockTransfer } from "./stockTransfer.model.js"
import { AppError } from "../../shared/errors/AppError.js"
import { bulkUpdateResponse, runBulkUpdate, uuidOfNumber } from "../../shared/utils/bulkUpdate.util.js"
import { posShape } from "../../shared/utils/posShape.js"
import { softDelete } from "../trash/softDelete.js"

// Every change moves stock rows other requests may hold: it is tried again when MySQL reports a deadlock.
const retried = (fn) => (...args) => retryOnDeadlock(() => fn(...args))
const transferService = {
  listTransfers: service.listTransfers,
  getTransferView: service.getTransferView,
  createTransfer: retried(service.createTransfer),
  replaceTransfer: retried(service.replaceTransfer),
  updateTransfer: retried(service.updateTransfer),
  receiveTransfer: retried(service.receiveTransfer),
  cancelTransfer: retried(service.cancelTransfer),
  reopenTransfer: retried(service.reopenTransfer),
  deleteTransfer: retried(service.deleteTransfer),
}

// The acting user with the request's location (a manager / cashier: their own).
const actorOf = (req, staff = req.user) => ({
  id: staff.id,
  role: req.user.role,
  location_id: req.auth?.location_id || req.user.location_id || null,
})

export const list = asyncHandler(async (req, res) => {
  if (posShape(req)) return posHistory.sendPage(res, await posHistory.stockTransfers(req))
  const data = await transferService.listTransfers(req.storeId)
  return apiResponse(res, 200, "OK", data)
})

export const create = asyncHandler(async (req, res) => {
  const { staff_ref, ...fields } = req.body
  // created_by = the staff member who sent it (PIN-picked), else the signed-in user.
  const staff = await resolveStaff(req.storeId, staff_ref == null ? null : String(staff_ref), req.user)
  const data = await transferService.createTransfer(req.storeId, fields, staff)
  if (posShape(req)) {
    return apiResponse(res, 201, "Stock Transfer Created", await posTransfer(data))
  }
  return apiResponse(res, 201, "Transfer created", data)
})

/** Everything still on the way arrives in full (a manager: what comes to their location). */
export const complete = asyncHandler(async (req, res) => {
  // :id = the transfer number (1, 2, 3…) or its UUID.
  const uuid = await uuidOfNumber(StockTransfer, "transfer_number", req.storeId, req.params.id, "Transfer")
  const data = await transferService.receiveTransfer(req.storeId, uuid, actorOf(req), parseReceive(req.body || {}))
  return apiResponse(res, 200, "Transfer completed", data)
})

export const cancel = asyncHandler(async (req, res) => {
  const { to_location_id, products } = parseReceive(req.body || {})
  const uuid = await uuidOfNumber(StockTransfer, "transfer_number", req.storeId, req.params.id, "Transfer")
  const data = await transferService.cancelTransfer(req.storeId, uuid, { to_location_id, products }, actorOf(req))
  return apiResponse(res, 200, "Transfer cancelled", data)
})

export const createBulk = asyncHandler(async (req, res) => {
  // staff_id may be sent once next to items[] or on each transfer.
  const fallbackStaff = req.body?.staff_id ?? req.body?.staffId ?? null
  const { local_ids, ...data } = await runBulkOnce(extractBulkItems(req.body), {
    storeId: req.storeId,
    kind: "stock_transfer",
    create: async (item) => {
      const { staff_ref, ...fields } = parseCreateTransfer(item)
      const ref = staff_ref ?? fallbackStaff
      const staff = await resolveStaff(req.storeId, ref == null ? null : String(ref), req.user)
      return transferService.createTransfer(req.storeId, fields, staff)
    },
    reload: (saved) => transferService.getTransferView(req.storeId, saved.id),
  })
  if (posShape(req)) {
    return posBulkResponse(res, data, "Stock Transfer Created", withLocalIds(await posTransfers(data.created), local_ids))
  }
  return apiResponse(res, bulkStatus(data), "Bulk stock transfers processed", data)
})

// ---- Bulk updates (POS offline sync): items[] = [{ id (transfer number), ...fields }] ----

function bulkTransferUpdate(message, handler) {
  return asyncHandler(async (req, res) => {
    const fallbackStaff = req.body?.staff_id ?? req.body?.staffId ?? null
    const data = await runBulkUpdate(req.body, {
      model: StockTransfer,
      column: "transfer_number",
      label: "Transfer",
      storeId: req.storeId,
      handler: async (uuid, fields) => {
        const ref = fields.staff_id ?? fields.staffId ?? fallbackStaff
        const staff = await resolveStaff(req.storeId, ref == null ? null : String(ref), req.user)
        return handler(req, uuid, fields, actorOf(req, staff))
      },
    })
    const rows = posShape(req) ? await posTransfers(data.created) : data.created
    return bulkUpdateResponse(res, data, message, rows)
  })
}

/**
 * PATCH /stock-transfers/bulk — { staff_id?, items: [{ id (transfer number), from_location_id?, note?,
 * destinations?: [{ to_location_id, products: [{ product_id, variant_id?, qty }] }] }] }: each item
 * the same as on create, plus id. The reply is the create reply too (short numbers, every channel).
 */
export const patchBulk = asyncHandler(async (req, res) => {
  const data = await runBulkUpdate(req.body, {
    model: StockTransfer,
    column: "transfer_number",
    label: "Transfer",
    storeId: req.storeId,
    handler: (uuid, fields) => transferService.replaceTransfer(req.storeId, uuid, parsePatchTransfer(fields)),
  })
  return bulkUpdateResponse(res, data, "Stock Transfers Updated", await posTransfers(data.created))
})

/** DELETE /stock-transfers/:id (transfer number) — soft delete of a transfer not received yet. */
export const remove = softDelete("stock_transfer", async (req, res) => {
  const uuid = await uuidOfNumber(StockTransfer, "transfer_number", req.storeId, req.params.id, "Transfer")
  const { view, deleted_at } = await transferService.deleteTransfer(req.storeId, uuid)
  const [data] = await posTransfers([view])
  return apiResponse(res, 200, "Stock Transfer Deleted", { ...data, deleted_at })
})

/** PATCH /stock-transfers/bulk/qty — { id, products: [{ product_id, to_location_id?, qty }] } (or qty for one product). */
export const patchBulkQty = bulkTransferUpdate("Stock Transfer Qty Updated", (req, uuid, fields) => {
  if (fields.qty === undefined && !Array.isArray(fields.products)) throw new AppError("products or qty is required", 400)
  return transferService.updateTransfer(req.storeId, uuid, { products: fields.products, qty: fields.qty })
})

/**
 * PATCH /stock-transfers/bulk/status — { id, status: completed | cancelled | on_the_way, to_location_id?, reopen? }.
 * on_the_way undoes a completed or cancelled transfer. reopen: true lets completed / cancelled do so too (a
 * completed one is cancelled after all…); without it they only act on what is still on the way, so a till
 * that syncs late never undoes what was received.
 */
export const patchBulkStatus = bulkTransferUpdate("Stock Transfer Status Updated", (req, uuid, fields, actor) => {
  const scope = parseReceive(fields)
  const undo = fields.status === "on_the_way" || ((fields.reopen === true || fields.reopen === "true") && ["completed", "cancelled"].includes(fields.status))
  if (undo) return transferService.reopenTransfer(req.storeId, uuid, fields.status, scope, actor)
  if (fields.status === "completed") return transferService.receiveTransfer(req.storeId, uuid, actor, scope)
  if (fields.status === "cancelled") return transferService.cancelTransfer(req.storeId, uuid, scope, actor)
  throw new AppError("status must be on_the_way, completed or cancelled", 400)
})

/** PATCH /stock-transfers/bulk/receive — { id, to_location_id?, products: [{ product_id, received_qty }], note? }. */
export const patchBulkReceive = bulkTransferUpdate("Stock Transfers Received", (req, uuid, fields, actor) => {
  const scope = parseReceive(fields)
  if (!scope.products && scope.received_qty === undefined) {
    throw new AppError("products [{ product_id, received_qty }] (or received_qty) is required", 400)
  }
  return transferService.receiveTransfer(req.storeId, uuid, actor, scope)
})
