/*
 * Who may open the real-time socket: the same checks as an HTTP request (verifyAccessToken), with
 * the access token in the handshake — io(url, { auth: { token } }) (or an Authorization: Bearer
 * header). Store staff only (store admin, manager, cashier). A store admin may name one location
 * (auth.locationId: its number or UUID) to hear only that location's stock; without it, every one.
 * A refused connection gets connect_error with err.message and err.data { status }.
 */
import { verifyAccessToken } from "../shared/middlewares/auth.middleware.js"
import { Location } from "../modules/locations/location.model.js"
import { PosDevice } from "../modules/pos/posDevice.model.js"

const STAFF_ROLES = new Set(["store_admin", "manager", "cashier"])

function refuse(message, status = 401) {
  const err = new Error(message)
  err.data = { status }
  return err
}

function tokenOf(handshake) {
  if (handshake.auth?.token) return String(handshake.auth.token).replace(/^Bearer\s+/i, "")
  const header = handshake.headers?.authorization || ""
  return header.startsWith("Bearer ") ? header.slice(7) : null
}

export async function socketAuth(socket, next) {
  try {
    const { user, auth } = await verifyAccessToken(tokenOf(socket.handshake))
    if (!STAFF_ROLES.has(user.role) || !auth.store_id) return next(refuse("Only store staff can use real-time sync", 403))

    let locationId = auth.location_id
    if (user.role === "store_admin") {
      const ref = socket.handshake.auth?.locationId ?? socket.handshake.auth?.location_id
      locationId = null
      if (ref !== undefined && ref !== null && String(ref).trim() !== "") {
        const value = String(ref).trim()
        const location = await Location.findOne({
          where: { store_id: auth.store_id, ...(/^\d+$/.test(value) ? { location_id_int: Number(value) } : { id: value }) },
          attributes: ["id"],
        })
        if (!location) return next(refuse("Location not found", 404))
        locationId = location.id
      }
    }
    const device = auth.device_id ? await PosDevice.findByPk(auth.device_id, { attributes: ["device_number"] }) : null
    socket.data = {
      userId: user.id,
      role: user.role,
      storeId: auth.store_id,
      locationId,
      deviceId: auth.device_id,
      deviceNumber: device?.device_number ?? null,
      sessionId: auth.sid,
    }
    next()
  } catch (err) {
    next(refuse(err.message || "Unauthorized", err.statusCode || 401))
  }
}
