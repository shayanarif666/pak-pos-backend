import { apiResponse } from "../../shared/utils/apiResponse.js"
import { asyncHandler } from "../../shared/utils/asyncHandler.js"
import { writeAudit } from "../../shared/utils/audit.util.js"
import { Store } from "../stores/store.model.js"
import * as adminService from "./admin.service.js"
import * as adminDataService from "./adminData.service.js"
import * as licenseService from "../stores/license.service.js"
import * as deviceService from "../pos/posDevice.service.js"

/** Raw SQL deletes: no model hook sees them, so each writes its own entry (after the wipe, or it would go too). */
const auditWipe = (req, fields) =>
  writeAudit({
    action: "delete",
    user_id: req.user.id,
    channel: "web",
    ip_address: req.ip,
    user_agent: req.get("user-agent"),
    ...fields,
    note: `${fields.note} (by ${req.user.name})`,
  })

export const registerSuperAdmin = asyncHandler(async (req, res) => {
  const data = await adminService.registerSuperAdmin(req.body, req.user || null)
  return apiResponse(res, 201, "Super Admin created", data)
})

export const listDataModules = asyncHandler(async (_req, res) => {
  const data = adminDataService.listDataModules()
  return apiResponse(res, 200, "OK", data)
})

/** DELETE /admin/stores/:storeId/data — clears one store data (the store and its admin stay). */
export const clearStoreData = asyncHandler(async (req, res) => {
  const data = await adminDataService.clearStoreData(req.params.storeId)
  const store = await Store.findOne({ where: { store_id_int: data.store.id } })
  await auditWipe(req, { entity_type: "stores", entity_id: store?.id, store_id: store?.id, store_id_int: store?.store_id_int, note: `All data of store ${data.store.name} cleared`, before_data: data })
  return apiResponse(res, 200, "Store data cleared", data)
})

export const deleteAllDbData = asyncHandler(async (req, res) => {
  const data = await adminDataService.deleteAllDbData()
  await auditWipe(req, { entity_type: "database", note: "Whole database cleared", before_data: data })
  return apiResponse(res, 200, "All database rows deleted", data)
})

export const deleteModuleAll = asyncHandler(async (req, res) => {
  const data = await adminDataService.deleteModuleAll(req.params.module)
  await auditWipe(req, { entity_type: data.module, note: `Every row of ${data.module} deleted`, before_data: data })
  return apiResponse(res, 200, `${req.params.module} rows deleted`, data)
})

export const deleteModuleById = asyncHandler(async (req, res) => {
  const data = await adminDataService.deleteModuleById(req.params.module, req.params.id)
  await auditWipe(req, { entity_type: data.module, entity_id: data.id, note: `One row of ${data.module} deleted`, before_data: data })
  return apiResponse(res, 200, "Row deleted", data)
})

export const bulkDeleteModule = asyncHandler(async (req, res) => {
  const data = await adminDataService.bulkDeleteModule(
    req.params.module,
    req.body.ids
  )
  await auditWipe(req, { entity_type: data.module, note: `${data.ids.length} row(s) of ${data.module} deleted`, before_data: data })
  return apiResponse(res, 200, "Rows deleted", data)
})

export const registerStore = asyncHandler(async (req, res) => {
  const data = await adminService.registerStore(req.body, req.user)
  return apiResponse(res, 201, "Store registered", data)
})

export const listStores = asyncHandler(async (req, res) => {
  const { rows, pagination } = await adminService.listStores(req.query)
  if (pagination) return res.status(200).json({ success: true, message: "OK", data: rows, pagination })
  return apiResponse(res, 200, "OK", rows)
})

export const getStore = asyncHandler(async (req, res) => {
  const data = await adminService.getStore(req.params.id)
  return apiResponse(res, 200, "OK", data)
})

export const patchStore = asyncHandler(async (req, res) => {
  const data = await adminService.patchStore(req.params.id, req.body)
  return apiResponse(res, 200, "Store updated", data)
})

export const createLicense = asyncHandler(async (req, res) => {
  const data = await licenseService.createLicense(req.body)
  return apiResponse(res, 201, "License created", data)
})

export const listLicenses = asyncHandler(async (req, res) => {
  const data = await licenseService.listAllLicenses()
  return apiResponse(res, 200, "OK", data)
})

export const getLicense = asyncHandler(async (req, res) => {
  const data = await licenseService.getAdminLicense(req.params.id)
  return apiResponse(res, 200, "OK", data)
})

export const patchLicense = asyncHandler(async (req, res) => {
  const data = await licenseService.updateLicense(req.params.id, req.body)
  return apiResponse(res, 200, "License updated", data)
})

export const listDevices = asyncHandler(async (req, res) => {
  const data = await deviceService.listAllDevices(req.query)
  return apiResponse(res, 200, "OK", data)
})

export const createDevice = asyncHandler(async (req, res) => {
  const data = await deviceService.adminCreateDevice(req.body)
  return apiResponse(res, 201, "Device registered", data)
})

export const revokeLicense = asyncHandler(async (req, res) => {
  const data = await licenseService.revokeLicense(
    req.params.id,
    req.body.revoked_reason
  )
  return apiResponse(res, 200, "License revoked", data)
})

export const renewLicense = asyncHandler(async (req, res) => {
  // Same short shape for every caller (Super Admin portal or POS).
  const { summary } = await licenseService.renewLicense(req.params.id, req.body, req.user)
  return apiResponse(res, 200, "Renew License Successfully", summary)
})

export const extendLicense = asyncHandler(async (req, res) => {
  const data = await licenseService.extendLicense(req.params.id, req.user)
  return apiResponse(res, 200, `License extended by ${licenseService.LICENSE_GRACE_DAYS} days`, data)
})

export const suspendLicense = asyncHandler(async (req, res) => {
  const data = await licenseService.suspendLicense(req.params.id, req.body.reason, req.user)
  return apiResponse(res, 200, "License suspended", data)
})

export const activateLicense = asyncHandler(async (req, res) => {
  const data = await licenseService.reactivateLicense(req.params.id, req.user)
  return apiResponse(res, 200, "License activated", data)
})
