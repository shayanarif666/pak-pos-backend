import { apiResponse } from "../../shared/utils/apiResponse.js"
import { asyncHandler } from "../../shared/utils/asyncHandler.js"
import { eventsAfter } from "./sync.service.js"

/** GET /sync/events?after=<seq> — the changes since the till's last seq (see sync.service.js). */
export const events = asyncHandler(async (req, res) => {
  const result = await eventsAfter(req)
  return apiResponse(res, 200, result.reset ? "Full Sync Needed" : "OK", result)
})
