import { retryOnDeadlock, wholeTransaction } from "../../db/sequelize.js"
import { changesBy, currentRequest } from "../../realtime/requestContext.js"
import { AppError } from "../../shared/errors/AppError.js"
import { NotFoundError } from "../../shared/errors/NotFoundError.js"
import { asyncHandler } from "../../shared/utils/asyncHandler.js"
import { captureReply } from "../../shared/utils/captureReply.util.js"
import { staffRefFrom } from "../../shared/utils/staff.util.js"
import { deviceUidOf } from "../../shared/utils/trace.util.js"
import { User } from "../auth/user.model.js"

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** deleted_at of an offline delete; null = now. A till clock that runs ahead does not delete in the future. */
export function deletedAtOf(body) {
  const value = body?.deleted_at ?? body?.deletedAt
  if (value === undefined || value === null || value === "") return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) throw new AppError("deleted_at must be a date and time, e.g. 2027-01-01T10:15:00.000Z", 400)
  return date.getTime() > Date.now() ? null : date
}

/** Who deletes: staffId of the item or the request (also somebody who has left since), else the signed-in user. */
async function deleterOf(req) {
  const ref = staffRefFrom(req.body) || staffRefFrom(req.bulkBody)
  if (!ref) return req.user
  const where = { store_id: req.storeId || req.user.store_id }
  if (/^\d+$/.test(ref)) where.user_number = Number(ref)
  else if (UUID_RE.test(ref)) where.id = ref
  else throw new AppError("staffId must be the staff member's number", 400)
  const staff = await User.findOne({ where })
  if (!staff) throw new NotFoundError(`Staff member ${ref} not found`)
  return staff
}

/**
 * Wraps the delete handler of a resource (single and, through bulkDelete, bulk): what it deletes gets a line
 * in Recently Deleted, saved together with the delete. Optional in the body, none of them needed:
 * staffId (who), device_uid (on which computer), deleted_at (when, for an offline delete).
 * The reply's data gets deleted_at (withDate: false = left as it is).
 */
export function softDelete(type, handler, { withDate = true } = {}) {
  return asyncHandler(async (req, res) => {
    const current = currentRequest()
    const deleted_at = deletedAtOf(req.body)
    const staff = await deleterOf(req)
    const device_uid = deviceUidOf(req.body, req.bulkBody)
    changesBy({ user_id: staff.id, device_uid })
    let trash
    let reply
    try {
      reply = await retryOnDeadlock(() => {
        trash = current.trash = {
          type,
          deleted_at,
          staff_id: staff.id,
          device_uid,
          by_location_id: staff.role === "store_admin" ? null : staff.location_id || req.auth?.location_id || null,
          channel: req.auth?.channel === "pos" ? "pos" : "web",
          data: {},
          saved: null,
        }
        return wholeTransaction(async () => {
          const done = await captureReply(handler, req)
          // An error reply that was not thrown must not leave half a delete.
          if (done.status >= 400) throw Object.assign(new Error(done.payload?.message || "Failed"), { statusCode: done.status })
          return done
        })
      })
    } finally {
      current.trash = null
    }
    const { status, payload } = reply
    const saved = trash.saved
    const body = { ...payload }
    if (saved && withDate) {
      body.data = payload?.data ? { ...payload.data, deleted_at: saved.deleted_at } : { id: saved.number, name: saved.title, deleted_at: saved.deleted_at }
    }
    // The portal's Undo. A till restores nothing, so it is not told.
    if (saved && trash.channel === "web") body.deleted_item_id = saved.item_id
    return res.status(status).json(body)
  })
}
