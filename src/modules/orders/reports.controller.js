import { apiResponse } from "../../shared/utils/apiResponse.js"
import { shortReportIds } from "../pos/posHistory.service.js"
import { asyncHandler } from "../../shared/utils/asyncHandler.js"
import * as reportsService from "./reports.service.js"
import { allLocationsReport, locationReport, posBreakdownReport } from "./reports.pos.service.js"
import { posShape } from "../../shared/utils/posShape.js"
import { loadLocation } from "../catalog/productStock.service.js"

function actorFromReq(req) {
  const user = req.user
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    store_id: req.auth?.store_id || user.store_id,
    store_id_int: user.store_id_int ?? req.auth?.store_number ?? null,
    location_id: req.auth?.location_id || user.location_id || null,
    location_id_int: user.location_id_int ?? req.auth?.location_number ?? null,
  }
}

/**
 * The query with locationId / location_id as the location's UUID: the POS and the API docs send the
 * location number (1, 2…), which used to match no order and gave an empty report.
 */
async function reportQuery(req) {
  const query = { ...req.query }
  const ref = query.location_id ?? query.locationId
  if (ref === undefined || ref === null || String(ref).trim() === "") return query
  if (String(ref).trim() === "all") {
    delete query.location_id
    delete query.locationId
    return query
  }
  const location = await loadLocation(req.auth?.store_id || req.user.store_id, String(ref).trim())
  query.location_id = location.id
  query.locationId = location.id
  return query
}

export const sales = asyncHandler(async (req, res) => {
  const data = await reportsService.salesReport(actorFromReq(req), await reportQuery(req))
  return apiResponse(res, 200, "OK", data)
})

export const payments = asyncHandler(async (req, res) => {
  const data = await reportsService.paymentsReport(actorFromReq(req), await reportQuery(req))
  return apiResponse(res, 200, "OK", data)
})

export const profit = asyncHandler(async (req, res) => {
  const data = await reportsService.profitReport(actorFromReq(req), await reportQuery(req))
  return apiResponse(res, 200, "OK", data)
})

export const dashboard = asyncHandler(async (req, res) => {
  const data = await reportsService.dashboardReport(actorFromReq(req), await reportQuery(req))
  return apiResponse(res, 200, "OK", data)
})

export const breakdown = asyncHandler(async (req, res) => {
  const data = await posBreakdownReport(actorFromReq(req), await reportQuery(req))
  if (posShape(req)) return apiResponse(res, 200, "OK", await shortReportIds(data))
  return apiResponse(res, 200, "OK", data)
})

/** POS ids as short numbers; the web dashboard keeps the full rows. */
async function reportReply(req, res, data) {
  return apiResponse(res, 200, "OK", posShape(req) ? await shortReportIds(data) : data)
}

export const allLocations = asyncHandler(async (req, res) => {
  return reportReply(req, res, await allLocationsReport(actorFromReq(req), await reportQuery(req)))
})

export const location = asyncHandler(async (req, res) => {
  return reportReply(req, res, await locationReport(actorFromReq(req), await reportQuery(req)))
})

export const exportOne = asyncHandler(async (req, res) => {
  const file = await reportsService.exportReport(actorFromReq(req), await reportQuery(req))
  res.setHeader("Content-Type", file.contentType)
  res.setHeader("Content-Disposition", `attachment; filename="${file.filename}"`)
  return res.status(200).send(file.body)
})
