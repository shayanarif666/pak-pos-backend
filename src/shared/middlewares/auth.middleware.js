import jwt from "jsonwebtoken"
import { env } from "../../config/env.js"
import { User } from "../../modules/auth/user.model.js"
import { Location } from "../../modules/locations/location.model.js"
import { UnauthorizedError } from "../errors/UnauthorizedError.js"
import { AppError } from "../errors/AppError.js"
import { NotFoundError } from "../errors/NotFoundError.js"

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
import {
  assertPosSessionUsable,
  assertSessionOpen,
  assertStaffLicense,
} from "../../modules/auth/auth.service.js"

export function authMiddleware(req, res, next) {
  return authenticate(req, res, next, {})
}

/**
 * Creating an order (POST /orders, /orders/bulk): the sale is always accepted, so a suspended
 * account, a suspended store and an expired / suspended license do not stop it.
 */
export function orderCreateAuth(req, res, next) {
  return authenticate(req, res, next, { orderCreate: true })
}

/**
 * Creating a refund (POST /orders/refunds/bulk, /refunds/complete/bulk): accepted even for a deleted or
 * suspended account, a token whose session has ended (logout), a suspended store, an expired / suspended
 * license, and a POS whose store has POS off or whose device is deactivated. The token itself must
 * still be a valid, unexpired access token of an account that exists.
 */
export function refundCreateAuth(req, res, next) {
  return authenticate(req, res, next, { orderCreate: true, refundCreate: true })
}

async function authenticate(req, res, next, { orderCreate = false, refundCreate = false }) {
  try {
    const header = req.headers.authorization || ""
    const token = header.startsWith("Bearer ") ? header.slice(7) : null
    // Logout stays allowed with an expired / suspended license, so sign-out can still close the session.
    const isLogout = req.originalUrl.split("?")[0].endsWith("/auth/logout")
    const { user, auth } = await verifyAccessToken(token, { orderCreate, refundCreate, skipLicense: isLogout })
    req.user = user
    req.auth = auth
    if (user.role === "store_admin") await applyChosenLocation(req)
    next()
  } catch (err) {
    next(err)
  }
}

/**
 * The checks of an access token, shared by the HTTP requests (above) and the real-time socket
 * (realtime/socketAuth.js): a valid unexpired access token, an account that is there and active,
 * an open session, a usable store license, and for a POS token a usable store / license / device.
 * Returns { user, auth } (auth = what req.auth holds); throws UnauthorizedError otherwise.
 */
export async function verifyAccessToken(token, { orderCreate = false, refundCreate = false, skipLicense = false } = {}) {
  if (!token) throw new UnauthorizedError("Missing access token")

  let payload
  try {
    payload = jwt.verify(token, env.JWT_SECRET)
  } catch {
    throw new UnauthorizedError("Invalid or expired token")
  }

  if (payload.type !== "access") {
    throw new UnauthorizedError("Invalid token type")
  }

  const user = await User.findByPk(payload.sub)
  if (!user || (user.deleted_at && !refundCreate)) throw new UnauthorizedError("Account is not available")
  // Deactivated staff: the token stops working at once.
  if (!user.is_active && !orderCreate) throw new UnauthorizedError("Account Suspended")
  if (!refundCreate) {
    if ((payload.tv ?? 0) !== (user.token_version ?? 0)) {
      throw new UnauthorizedError("Session has ended. Sign in again.")
    }
    await assertSessionOpen(payload)
  }
  // Expired / suspended store license: 403 with data.code, the dashboard signs the user out.
  if (!orderCreate && !skipLicense) {
    await assertStaffLicense(user)
  }
  if (payload.channel === "pos" && !refundCreate) {
    await assertPosSessionUsable(user.store_id, payload, { skipStoreAndLicense: orderCreate })
  }

  return {
    user,
    auth: {
      id: user.id,
      role: user.role,
      store_id: user.store_id || payload.store_id || null,
      location_id: user.location_id || payload.location_id || null,
      store_number: user.store_id_int ?? payload.store_number ?? null,
      location_number: user.location_id_int ?? payload.location_number ?? null,
      channel: payload.channel || null,
      device_id: payload.device_id || null,
      license_id: payload.license_id || null,
      sid: payload.sid || null,
    },
  }
}

/**
 * The store admin works across every location of the store; their token carries only the store.
 * A location_id in the request body (the location's number, e.g. 2, or its UUID), or the older
 * X-Location-Id header, picks the one this request acts on — register sessions, stock movements,
 * orders and anything else that uses req.auth.location_id. Without either, the admin's own
 * location is used, as before. Managers and cashiers always stay on their token's location.
 */
async function applyChosenLocation(req) {
  // A write request may name the location in its body: { location_id: 1, ... } or, for a bulk
  // request, { location_id: 1, items: [...] } (locationId is accepted too).
  const body = req.method !== "GET" && req.body && typeof req.body === "object" ? req.body : null
  const bodyKey = body
    ? ["location_id", "locationId"].find((key) => body[key] !== undefined && body[key] !== null && body[key] !== "")
    : null
  const raw = String(bodyKey ? body[bodyKey] : req.headers["x-location-id"] || "").trim()
  if (!raw || !req.auth.store_id) return
  const label = bodyKey || "X-Location-Id"
  const where = { store_id: req.auth.store_id, is_active: true }
  if (/^\d+$/.test(raw)) where.location_id_int = Number(raw)
  else if (UUID_RE.test(raw)) where.id = raw
  else throw new AppError(`${label} must be a location number or UUID`, 400)
  const location = await Location.findOne({ where, attributes: ["id", "location_id_int"] })
  if (!location) throw new NotFoundError("Location not found")
  req.auth.location_id = location.id
  req.auth.location_number = location.location_id_int
  // Validators downstream expect the location's UUID under location_id.
  if (bodyKey) {
    delete body.locationId
    body.location_id = location.id
  }
}

export function optionalAuth(req, res, next) {
  const header = req.headers.authorization || ""
  if (!header.startsWith("Bearer ")) return next()
  return authMiddleware(req, res, next)
}
