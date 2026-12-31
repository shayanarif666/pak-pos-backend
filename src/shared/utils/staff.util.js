import { Op } from "sequelize"
import { User } from "../../modules/auth/user.model.js"
import { NotFoundError } from "../errors/NotFoundError.js"
import { AppError } from "../errors/AppError.js"
import { deviceUidOf } from "./trace.util.js"

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const STAFF_ROLES = ["store_admin", "manager", "cashier"]

/** First present value among `keys` in body (staff_id / staffId by default). */
export function staffRefFrom(body, keys = ["staff_id", "staffId"]) {
  if (!body || typeof body !== "object") return null
  for (const key of keys) {
    const value = body[key]
    if (value !== undefined && value !== null && value !== "") return String(value).trim()
  }
  return null
}

/**
 * Who did the work. Only a store admin or manager holds a token; a cashier is picked by PIN on
 * the till and the POS sends their staff id (user number, e.g. 3, or UUID). Without one, the
 * token's own user is the staff member.
 */
export async function resolveStaff(storeId, ref, fallbackUser) {
  if (!ref) return fallbackUser
  const where = { store_id: storeId, is_active: true, role: { [Op.in]: STAFF_ROLES } }
  if (/^\d+$/.test(ref)) where.user_number = Number(ref)
  else if (UUID_RE.test(ref)) where.id = ref
  else throw new AppError("staff_id must be the staff member's number or UUID", 400)
  const staff = await User.findOne({ where })
  if (!staff) throw new NotFoundError("Staff member not found")
  return staff
}

/**
 * The request actor with the staff member as the one acting: ids written as cashier_id /
 * staff_id / created_by become the staff member's, while the store and location stay the
 * request's (token, or the store admin's chosen location_id).
 */
export function actingAs(actor, staff) {
  if (!staff || staff.id === actor.id) return actor
  return {
    ...actor,
    id: staff.id,
    name: staff.name,
    email: staff.email,
    phone: staff.phone,
    role: staff.role,
    user_number: staff.user_number,
  }
}

const BRANCH_ROLES = new Set(["manager", "cashier"])

/**
 * Remembers staff_id / staffId of the raw body before validate() replaces req.body with only the
 * fields it knows (so a till can say which PIN-picked staff member is adding a category / product).
 */
export function keepStaffRef(req, _res, next) {
  req.staffRef = staffRefFrom(req.body || {})
  req.deviceUid = deviceUidOf(req.body)
  next()
}

/**
 * Who adds a catalog row: the signed-in user, or the staff member the till sent as staff_id (a
 * cashier, who never holds a token). A manager / cashier works at the till's location (else their own).
 */
export async function catalogActor(req, ref) {
  const user = req.user?.get ? req.user.get({ plain: true }) : { ...req.user }
  const base = { ...user, location_id: req.auth?.location_id || user.location_id || null }
  const staff = await resolveStaff(base.store_id || req.storeId, ref || null, null)
  if (!staff) return base
  const actor = actingAs(base, staff)
  if (BRANCH_ROLES.has(staff.role)) actor.location_id = base.location_id || staff.location_id || null
  return actor
}
