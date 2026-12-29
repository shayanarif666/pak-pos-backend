import { AppError } from "../../shared/errors/AppError.js"

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const STAFF_ROLES = ["manager", "cashier"]

function requireString(body, key, { min = 1, max = 500 } = {}) {
  const value = body[key]
  if (typeof value !== "string" || !value.trim()) {
    throw new AppError(`${key} is required`, 400)
  }
  const trimmed = value.trim()
  if (trimmed.length < min || trimmed.length > max) {
    throw new AppError(`${key} length is invalid`, 400)
  }
  return trimmed
}

function optionalString(body, key) {
  if (body[key] === undefined || body[key] === null || body[key] === "") return null
  return String(body[key]).trim()
}

function requirePin(body, key) {
  const pin = requireString(body, key, { min: 4, max: 6 })
  if (!/^\d+$/.test(pin)) throw new AppError(`${key} must be 4–6 digits`, 400)
  return pin
}

function optionalUuid(body, key) {
  const value = optionalString(body, key)
  if (!value) return null
  if (!UUID_RE.test(value)) throw new AppError(`${key} must be a UUID`, 400)
  return value
}

// A location reference: its number (e.g. 1) or UUID; location_id or locationId.
function optionalLocationRef(body) {
  const key = body.location_id != null && body.location_id !== "" ? "location_id" : "locationId"
  const value = optionalString(body, key)
  if (!value) return null
  if (!(/^[1-9][0-9]*$/.test(value) || UUID_RE.test(value))) {
    throw new AppError(key + " must be a location number or UUID", 400)
  }
  return value
}

export function parseCreateStaff(body) {
  const role = requireString(body, "role")
  if (!STAFF_ROLES.includes(role)) {
    throw new AppError("role must be manager or cashier", 400)
  }

  return {
    name: requireString(body, "name"),
    email: requireString(body, "email").toLowerCase(),
    // A cashier signs in on the POS with the PIN only: no password (one sent is ignored).
    // A manager has both a password (dashboard) and a PIN (POS).
    password: role === "cashier" ? null : requireString(body, "password", { min: 6, max: 128 }),
    pin: requirePin(body, "pin"),
    role,
    phone: optionalString(body, "phone"),
    location_id: optionalLocationRef(body),
  }
}

/** PATCH /staff/bulk/password — a forgotten password (min 6) and / or PIN reset. */
export function parseStaffPasswordReset(body) {
  const patch = {}
  if (body.password !== undefined) patch.password = requireString(body, "password", { min: 6, max: 128 })
  if (body.pin !== undefined) patch.pin = requirePin(body, "pin")
  if (!Object.keys(patch).length) throw new AppError("Send password and / or pin", 400)
  return patch
}

export function parsePatchStaff(body) {
  const patch = {}
  if (body.name !== undefined) patch.name = requireString(body, "name")
  if (body.email !== undefined) patch.email = requireString(body, "email").toLowerCase()
  if (body.phone !== undefined) patch.phone = optionalString(body, "phone")
  // The password is not edited here (staff reset it with POST /auth/forgot-password), except with role
  // manager: a cashier has none, so one who becomes a manager is given it.
  if (body.role === "manager" && body.password) patch.password = requireString(body, "password", { min: 6, max: 128 })
  if (body.pin !== undefined) patch.pin = requirePin(body, "pin")
  if (body.location_id !== undefined) {
    // The location number (e.g. 1) or its UUID.
    const ref = String(body.location_id ?? "").trim()
    if (!/^[0-9]+$/.test(ref) && !optionalUuid(body, "location_id")) {
      throw new AppError("location_id must be a location number or UUID", 400)
    }
    patch.location_id = ref
  }
  if (body.is_active !== undefined) patch.is_active = Boolean(body.is_active)
  if (body.role !== undefined) {
    if (!STAFF_ROLES.includes(body.role)) {
      throw new AppError("role must be manager or cashier", 400)
    }
    patch.role = body.role
  }
  if (!Object.keys(patch).length) {
    throw new AppError("No fields to update", 400)
  }
  return patch
}
