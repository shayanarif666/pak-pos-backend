import { apiResponse } from "../../shared/utils/apiResponse.js"
import { asyncHandler } from "../../shared/utils/asyncHandler.js"
import { extractBulkItems, runBulk } from "../../shared/utils/bulk.util.js"
import { bulkUpdateResponse } from "../../shared/utils/bulkUpdate.util.js"
import { pageOf, sendPage } from "../pos/posHistory.service.js"
import * as trashService from "./trash.service.js"

const actorOf = (req) => ({
  id: req.user.id,
  role: req.user.role,
  store_id: req.storeId,
  location_id: req.auth?.location_id || req.user.location_id || null,
})

export const list = asyncHandler(async (req, res) => {
  const { page, limit, offset } = pageOf(req.query)
  const { rows, count } = await trashService.listDeleted(actorOf(req), req.query, { limit, offset })
  return sendPage(res, { rows, pagination: { page, limit, total: count, total_pages: Math.max(1, Math.ceil(count / limit)) } })
})

export const preview = asyncHandler(async (req, res) => apiResponse(res, 200, "OK", await trashService.previewRestore(actorOf(req), req.params.id)))

/** POST /deleted-items/restore { items: [{ id, with_staff? }] }: each one on its own, those that fail in failed[]. */
export const restore = asyncHandler(async (req, res) => {
  const channel = req.auth?.channel === "pos" ? "pos" : "web"
  const data = await runBulk(extractBulkItems(req.body), (item) => trashService.restoreItem(actorOf(req), item, { channel }))
  return bulkUpdateResponse(res, data, "Restored", data.created)
})
