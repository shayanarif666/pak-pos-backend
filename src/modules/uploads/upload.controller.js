import { apiResponse } from "../../shared/utils/apiResponse.js"
import { asyncHandler } from "../../shared/utils/asyncHandler.js"
import { AppError } from "../../shared/errors/AppError.js"
import {
  publicUpload,
  uploadImageBuffer,
} from "../../shared/utils/cloudinary.util.js"
import { writeAudit } from "../../shared/utils/audit.util.js"
import { parseUploadQuery } from "./upload.validation.js"

export const create = asyncHandler(async (req, res) => {
  if (!req.file) throw new AppError("file is required", 400)
  const { kind } = parseUploadQuery(req.query)
  const storeId = req.storeId || req.user?.store_id || "platform"
  const result = await uploadImageBuffer(req.file.buffer, {
    folder: `pak-pos/${storeId}/${kind}`,
    filename: req.file.originalname,
  })
  await writeAudit({
    action: "create",
    entity_type: "uploads",
    store_id: req.auth?.store_id,
    store_id_int: req.auth?.store_number,
    location_id: req.auth?.location_id,
    location_id_int: req.auth?.location_number,
    user_id: req.user.id,
    channel: "web",
    ip_address: req.ip,
    user_agent: req.get("user-agent"),
    note: `Image uploaded (${kind}): ${req.file.originalname}`,
    after_data: { kind, url: result.secure_url, bytes: result.bytes },
  })
  return apiResponse(res, 201, "File uploaded", publicUpload(result))
})
