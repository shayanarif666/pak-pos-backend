import { Op } from "sequelize"
import { StaffSession } from "./staffSession.model.js"
import { Location } from "../locations/location.model.js"
import { getStoreForManager } from "../stores/store.service.js"
import { changesOf, writeAudit } from "../../shared/utils/audit.util.js"
import { actingUserId } from "../../realtime/requestContext.js"
import { nextStaffSessionNumber } from "../../shared/utils/counter.util.js"
import { ConflictError } from "../../shared/errors/ConflictError.js"
import { NotFoundError } from "../../shared/errors/NotFoundError.js"
import { AppError } from "../../shared/errors/AppError.js"
import { User } from "../auth/user.model.js"
import { PosDevice } from "./posDevice.model.js"
import { resolveDevice } from "./registerSession.service.js"

// How far a till's clock may be off from the server's.
const CLOCK_DRIFT_MS = 15 * 60 * 1000

/** A clock in / out time cannot be in the future. */
function notInFuture(date, label) {
  if (date && new Date(date).getTime() > Date.now() + CLOCK_DRIFT_MS) throw new AppError(`${label} cannot be in the future`, 400)
}

/**
 * When a shift ended: after it started. A clock out a few minutes before the clock in is a till whose clock
 * is behind the one the clock in was saved with: the shift ends when it started (0 hours, never below).
 */
export function shiftEnd(start, end) {
  const from = new Date(start).getTime()
  const at = new Date(end).getTime()
  if (at >= from) return new Date(end)
  if (from - at <= CLOCK_DRIFT_MS) return new Date(start)
  throw new AppError("The clock out time cannot be before the clock in time", 400)
}

/** POS shape: { id, staff, location, device_id, status, opening_at | closing_at } with short numbers. */
async function publicStaffSession(row, staff) {
  const location = row.location_id ? await Location.findByPk(row.location_id, { attributes: ["location_id_int", "name"] }) : null
  // device_id: the till of this action — the clock-in till on a clock in, the clock-out till on a clock out.
  const deviceRef = row.status === "clock_in" ? row.device_id : row.clock_out_device_id
  const device = deviceRef ? await PosDevice.findByPk(deviceRef, { attributes: ["device_number"] }) : null
  const base = {
    id: row.session_number,
    staff: { id: staff.user_number, name: staff.name, role: staff.role },
    location: location ? { id: location.location_id_int, name: location.name } : null,
    device_id: device?.device_number ?? null,
    status: row.status,
  }
  return row.status === "clock_in"
    ? { ...base, opening_at: row.clock_in_at }
    : { ...base, closing_at: row.clock_out_at }
}

async function audit(action, row, staff) {
  await writeAudit({
    action,
    entity_type: "staff_sessions",
    entity_id: row.id,
    store_id: row.store_id,
    store_id_int: row.store_id_int,
    location_id: row.location_id,
    location_id_int: row.location_id_int,
    user_id: staff.id,
    channel: "pos",
  })
}

/**
 * Clock in: starts the staff member's attendance at the request's location (token, or the store
 * admin's location_id). A staff member can be clocked in only once at a time.
 */
export async function clockIn(actor, staff, { clocked_at = null, device_id = null } = {}) {
  notInFuture(clocked_at, "The clock in time")
  const store = await getStoreForManager(actor.store_id)
  const open = await StaffSession.findOne({
    where: { store_id: store.id, user_id: staff.id, status: "clock_in" },
  })
  if (open) throw new ConflictError("This staff member is already clocked in")

  const locationId = actor.location_id || staff.location_id || null
  const location = locationId
    ? await Location.findOne({
        where: { id: locationId, store_id: store.id },
        attributes: ["id", "location_id_int"],
      })
    : null
  // deviceId: the till (its number, UUID or device_uid), at this location; else the token's till.
  const device = device_id ? await resolveDevice(store.id, location?.id || null, { deviceId: String(device_id) }) : null

  const row = await StaffSession.create({
    store_id: store.id,
    store_id_int: store.store_id_int,
    session_number: await nextStaffSessionNumber(store.id),
    location_id: location?.id || null,
    location_id_int: location?.location_id_int ?? null,
    user_id: staff.id,
    device_id: device?.id || actor.device_id || null,
    status: "clock_in",
    clock_in_at: clocked_at || new Date(),
  })
  await audit("clock_in", row, staff)
  return publicStaffSession(row, staff)
}

/** Clock out: ends the staff member's open attendance session. */
export async function clockOut(actor, staff, { clocked_at = null, device_id = null } = {}) {
  const row = await StaffSession.findOne({
    where: { store_id: actor.store_id, user_id: staff.id, status: "clock_in" },
    order: [["clock_in_at", "DESC"]],
  })
  if (!row) throw new NotFoundError("This staff member is not clocked in")
  notInFuture(clocked_at, "The clock out time")
  const endedAt = shiftEnd(row.clock_in_at, clocked_at || new Date())
  // deviceId: the till they clock out on (its number, UUID or device_uid), at the session's location.
  const device = device_id ? await resolveDevice(actor.store_id, row.location_id || null, { deviceId: String(device_id) }) : null
  await row.update({ status: "clock_out", clock_out_at: endedAt, clock_out_device_id: device?.id || actor.device_id || null })
  await audit("clock_out", row, staff)
  return publicStaffSession(row, staff)
}

/** Whether each user is on duty right now: Map(user_id -> "clock_in" | "clock_out"). */
export async function clockStatusOf(storeId, userIds) {
  const ids = [...new Set(userIds.filter(Boolean))]
  if (!ids.length) return new Map()
  const rows = await StaffSession.findAll({
    where: { store_id: storeId, user_id: { [Op.in]: ids }, status: "clock_in" },
    attributes: ["user_id"],
  })
  const on = new Set(rows.map((row) => row.user_id))
  return new Map(ids.map((id) => [id, on.has(id) ? "clock_in" : "clock_out"]))
}

/**
 * A manager corrects an attendance row: clock_in_at / clock_out_at (e.g. the cashier forgot to
 * clock out) and the tills: clock_in_device_id / clock_out_device_id (device number, UUID or
 * device_uid at the session's location; null clears it). Setting clock_out_at closes the session.
 * A manager only at their own location.
 */
export async function updateStaffSession(actor, id, fields) {
  const row = await StaffSession.findOne({ where: { id, store_id: actor.store_id } })
  if (!row) throw new NotFoundError("Staff session not found")
  if (actor.role !== "store_admin" && row.location_id && row.location_id !== actor.location_id) {
    throw new NotFoundError("Staff session not found")
  }
  const dateOf = (key) => {
    if (fields[key] === undefined) return undefined
    const date = new Date(fields[key])
    if (fields[key] === null || Number.isNaN(date.getTime())) throw new AppError(`${key} must be a date-time`, 400)
    return date
  }
  const clockIn = dateOf("clock_in_at")
  const clockOut = dateOf("clock_out_at")
  const deviceOf = async (key) => {
    if (fields[key] === undefined) return undefined
    if (fields[key] === null || String(fields[key]).trim() === "") return null
    const device = await resolveDevice(row.store_id, row.location_id || null, { deviceId: String(fields[key]).trim() })
    return device.id
  }
  const inDevice = await deviceOf("clock_in_device_id")
  const outDevice = await deviceOf("clock_out_device_id")
  if ([clockIn, clockOut, inDevice, outDevice].every((value) => value === undefined)) {
    throw new AppError("Send clock_in_at, clock_out_at, clock_in_device_id and / or clock_out_device_id", 400)
  }
  notInFuture(clockIn, "clock_in_at")
  notInFuture(clockOut, "clock_out_at")
  const start = clockIn ?? row.clock_in_at
  const end = clockOut ?? row.clock_out_at
  if (end && start && new Date(end) <= new Date(start)) throw new AppError("clock_out_at must be after clock_in_at", 400)

  const patch = {
    ...(clockIn ? { clock_in_at: clockIn } : {}),
    ...(clockOut ? { clock_out_at: clockOut, status: "clock_out" } : {}),
    ...(inDevice !== undefined ? { device_id: inDevice } : {}),
    ...(outDevice !== undefined ? { clock_out_device_id: outDevice } : {}),
  }
  const changed = changesOf(row, patch)
  await row.update(patch)
  const staff = await User.findByPk(row.user_id, { attributes: ["id", "user_number", "name", "role"] })
  await writeAudit({
    ...changed,
    note: `session #${row.session_number} of ${staff?.name || "staff"} edited`,
    action: "update",
    entity_type: "staff_sessions",
    entity_id: row.id,
    store_id: row.store_id,
    store_id_int: row.store_id_int,
    location_id: row.location_id,
    location_id_int: row.location_id_int,
    user_id: actor.id,
    channel: "pos",
  })
  // The corrected row with both tills (device numbers), in place of the one device_id of a clock in / out.
  const { device_id: _device, ...session } = await publicStaffSession(row, staff)
  const numberOf = async (id) => (id ? (await PosDevice.findByPk(id, { attributes: ["device_number"] }))?.device_number ?? null : null)
  return { ...session, clock_in_device_id: await numberOf(row.device_id), clock_out_device_id: await numberOf(row.clock_out_device_id) }
}

/** A session by its UUID or session number, visible to the actor (a manager: their location). */
async function visibleSession(actor, ref) {
  const value = String(ref ?? "").trim()
  const where = /^\d+$/.test(value) ? { store_id: actor.store_id, session_number: Number(value) } : { store_id: actor.store_id, id: value }
  const row = await StaffSession.findOne({ where })
  if (!row || (actor.role !== "store_admin" && row.location_id && row.location_id !== actor.location_id)) {
    throw new NotFoundError("Staff session not found")
  }
  return row
}

/** PATCH /staff-sessions/:id — clock_in_at / clock_out_at (session number or UUID). */
export async function updateStaffSessionByRef(actor, ref, fields) {
  const row = await visibleSession(actor, ref)
  return updateStaffSession(actor, row.id, fields)
}

/** DELETE /staff-sessions/:id — soft delete: the row stays, lists and reports leave it out. */
export async function deleteStaffSession(actor, ref) {
  const row = await visibleSession(actor, ref)
  await row.destroy()
  await writeAudit({
    action: "delete",
    entity_type: "staff_sessions",
    entity_id: row.id,
    store_id: row.store_id,
    store_id_int: row.store_id_int,
    location_id: row.location_id,
    location_id_int: row.location_id_int,
    user_id: actingUserId(actor),
    channel: "web",
    note: `session #${row.session_number} deleted (soft)`,
  })
  return { id: row.session_number, deleted: true }
}
