import jwt from "jsonwebtoken"
import { Op, UniqueConstraintError } from "sequelize"
import { sequelize } from "../../db/sequelize.js"
import { env, isProduction } from "../../config/env.js"
import { User } from "./user.model.js"
import { UserSession } from "./userSession.model.js"
import { AuthToken } from "./authToken.model.js"
import { Customer } from "../customers/customer.model.js"
import { Store } from "../stores/store.model.js"
import { StoreLicense } from "../stores/storeLicense.model.js"
import { Location } from "../locations/location.model.js"
import { PosDevice } from "../pos/posDevice.model.js"
import { findLiveStoreBySlug, publicStore } from "../stores/store.service.js"
import { visibilityFromRecordChannel } from "../../db/channelVisibility.js"
import { assertStoreLicenseUsable, publicLicense } from "../stores/license.service.js"
import { assertUserPinAvailable, PIN_TAKEN_MESSAGE } from "./pin.util.js"
import { hashPassword, comparePassword } from "../../shared/utils/hash.util.js"
import { hashToken, randomToken } from "../../shared/utils/token.util.js"
import { isExpired } from "../../shared/utils/date.util.js"
import { writeAudit } from "../../shared/utils/audit.util.js"
import { nextCustomerNumber, nextUserNumber } from "../../shared/utils/counter.util.js"
import {
  sendPasswordChangedEmail,
  sendPasswordResetEmail,
} from "../../shared/utils/mail.util.js"
import { ConflictError } from "../../shared/errors/ConflictError.js"
import { UnauthorizedError } from "../../shared/errors/UnauthorizedError.js"
import { AppError } from "../../shared/errors/AppError.js"

const RESET_TTL_MS = 60 * 60 * 1000
const VERIFY_TTL_MS = 7 * 24 * 60 * 60 * 1000
const STAFF_ROLES = new Set(["store_admin", "manager", "cashier"])
/** What a deactivated staff account gets on sign-in, PIN check and token use. */
const ACCOUNT_SUSPENDED = "Account Suspended"

// PIN is only echoed on staff-management screens, never on login / me.
export function publicUser(user, { includePin = false } = {}) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    ...(includePin ? { pin: user.pin || null } : {}),
    role: user.role,
    store_id: user.store_id,
    store_number: user.store_id_int,
    user_number: user.user_number,
    location_id: user.location_id,
    location_number: user.location_id_int,
    is_verified: user.is_verified,
    is_active: user.is_active,
    last_login_at: user.last_login_at,
    created_at: user.created_at,
  }
}

// POS shape of a staff member (login user, users[] and PIN verify): short user number as id,
// the plain PIN (the till checks cashiers offline) and the store's trial / active status.
export function publicPosStaff(user, store, { withLocation = false, locationNumber = null } = {}) {
  return {
    id: user.user_number,
    ...(withLocation ? { locationId: locationNumber } : {}),
    name: user.name,
    email: user.email,
    pin: user.pin || null,
    role: user.role,
    phone: user.phone,
    is_active: user.is_active,
  }
}

function publicLocation(row) {
  if (!row) return null
  return {
    id: row.id,
    store_id: row.store_id,
    location_number: row.location_id_int,
    name: row.name,
    address_line: row.address_line,
    city: row.city,
    country: row.country,
    postal_code: row.postal_code,
    phone: row.phone,
    is_default: row.is_default,
    is_active: row.is_active,
  }
}

function publicDevice(row) {
  if (!row) return null
  return {
    id: row.id,
    location_id: row.location_id,
    location_number: row.location_id_int,
    device_uid: row.device_uid,
    name: row.name,
    platform: row.platform,
    app_version: row.app_version,
    last_seen_at: row.last_seen_at,
    is_active: row.is_active,
  }
}

async function licenseForLocation(storeId, locationId) {
  const license = await StoreLicense.findOne({
    where: { store_id: storeId },
    include: [
      {
        model: PosDevice,
        as: "device",
        required: true,
        where: { location_id: locationId },
      },
    ],
    order: [["updated_at", "DESC"]],
  })
  return license ? publicLicense(license) : null
}

async function devicesForLocation(storeId, locationId) {
  const rows = await PosDevice.findAll({
    where: { store_id: storeId, location_id: locationId },
    order: [["created_at", "ASC"]],
  })
  return rows.map(publicDevice)
}

const posLocation = (row) => ({ id: row.location_id_int, name: row.name, address: row.address_line || "" })

/**
 * POS login (store admin / manager): the store with its trial / active status, the location(s)
 * and the staff the till may switch to by PIN, all with the short numbers the POS works with.
 * The signed-in user is the first row of users[] (no separate user object).
 * - Store admin: locations[] (every active location) and users[] (the admin, locationId null,
 *   then every manager and cashier, each with locationId).
 * - Manager: location{} (their own) and users[] (the manager, then the cashiers of that location).
 */
async function posLoginBody(pos, user) {
  const body = await buildPosLogin(pos, user)
  const self = publicPosStaff(user, null, { withLocation: user.role === "store_admin" })
  if (!body) return { users: [self] }
  return { ...body, users: [self, ...body.users] }
}

async function buildPosLogin(pos, user) {
  if (!pos?.license_id) return null
  const store = await Store.findByPk(user.store_id, {
    attributes: ["id", "store_id_int", "name", "status", "trial_ends_at", "default_location_id"],
  })
  if (!store) return null
  const storeSummary = {
    id: store.store_id_int,
    name: store.name,
    status: store.status,
    trial_ended_at: store.trial_ends_at,
  }

  if (user.role === "store_admin") {
    const locations = await Location.findAll({
      where: { store_id: store.id, is_active: true },
      attributes: ["id", "location_id_int", "name", "address_line"],
      order: [["location_id_int", "ASC"]],
    })
    const numberOf = new Map(locations.map((row) => [row.id, row.location_id_int]))
    const users = numberOf.size
      ? await User.findAll({
          where: {
            store_id: store.id,
            is_active: true,
            role: { [Op.in]: ["manager", "cashier"] },
            location_id: { [Op.in]: [...numberOf.keys()] },
          },
          order: [["user_number", "ASC"]],
        })
      : []
    return {
      store: storeSummary,
      locations: locations.map(posLocation),
      users: users.map((row) =>
        publicPosStaff(row, store, { withLocation: true, locationNumber: numberOf.get(row.location_id) })
      ),
    }
  }

  const locationId = user.location_id || store.default_location_id
  const location = locationId
    ? await Location.findByPk(locationId, { attributes: ["id", "location_id_int", "name", "address_line"] })
    : null
  const cashiers = location
    ? await User.findAll({
        where: { store_id: store.id, is_active: true, role: "cashier", location_id: location.id },
        order: [["user_number", "ASC"]],
      })
    : []
  return {
    store: storeSummary,
    location: location ? posLocation(location) : null,
    users: cashiers.map((row) => publicPosStaff(row, store)),
  }
}

/**
 * PIN verification on a signed-in till: finds the active staff member (cashier, manager or the
 * store admin) with this PIN at the request's location. PINs are unique per location; the store
 * admin's PIN works at any of the store's locations.
 */
export async function verifyPin(actor, pin) {
  const value = String(pin ?? "").trim()
  if (!value) throw new AppError("pin is required", 400)
  const rows = await User.findAll({
    where: {
      store_id: actor.store_id,
      pin: value,
      role: { [Op.in]: [...STAFF_ROLES] },
      deleted_at: null,
    },
  })
  const pick = (list) =>
    list.find((row) => row.location_id && row.location_id === actor.location_id) ||
    list.find((row) => row.role === "store_admin")
  const staff = pick(rows.filter((row) => row.is_active))
  if (!staff) {
    // The PIN belongs to a deactivated staff member here: tell the till the account is suspended.
    if (pick(rows.filter((row) => !row.is_active))) throw new AppError(ACCOUNT_SUSPENDED, 403)
    throw new UnauthorizedError("Invalid PIN")
  }
  const store = await Store.findByPk(actor.store_id, { attributes: ["id", "status"] })
  return publicPosStaff(staff, store)
}

async function buildStaffSession(user) {
  if (!user.store_id || !STAFF_ROLES.has(user.role)) return {}

  const store = await Store.findByPk(user.store_id)
  const storeInfo = publicStore(store)

  if (user.role === "store_admin") {
    const locations = await Location.findAll({
      where: { store_id: user.store_id },
      order: [
        ["is_default", "DESC"],
        ["location_id_int", "ASC"],
      ],
    })
    const locationsInfo = []
    for (const loc of locations) {
      const devices = await devicesForLocation(user.store_id, loc.id)
      const license = await licenseForLocation(user.store_id, loc.id)
      locationsInfo.push({
        ...publicLocation(loc),
        license,
        devices,
        device_count: devices.length,
      })
    }
    return {
      store: storeInfo,
      locations: locationsInfo,
    }
  }

  const location = user.location_id
    ? await Location.findOne({
        where: { id: user.location_id, store_id: user.store_id },
      })
    : null
  const devices = location ? await devicesForLocation(user.store_id, location.id) : []
  const license = location ? await licenseForLocation(user.store_id, location.id) : null

  return {
    store: storeInfo,
    location: location
      ? {
          ...publicLocation(location),
          license,
          devices,
          device_count: devices.length,
        }
      : null,
  }
}

async function tokenClaims(user) {
  if (!user.store_id) {
    return {
      store_id: null,
      location_id: null,
      store_number: null,
      location_number: null,
    }
  }
  const store = await Store.findByPk(user.store_id)
  return {
    store_id: user.store_id,
    location_id: user.location_id || store?.default_location_id || null,
    store_number: user.store_id_int ?? null,
    location_number: user.location_id_int ?? store?.default_location_id_int ?? null,
  }
}

function posClaims(pos) {
  if (!pos) return {}
  return { channel: "pos", license_id: pos.license_id, device_id: pos.device_id }
}

// POS tills are mostly offline and can't hit /auth/refresh to renew a short-lived token, so POS
// sessions get a 10-year expiry on both tokens instead of the web dashboard's short-lived ones.
const POS_TOKEN_EXPIRES_IN = "3650d"

function signTokens(user, extras = {}, pos = null, sid = null) {
  const accessExpiresIn = pos ? POS_TOKEN_EXPIRES_IN : env.JWT_ACCESS_EXPIRES_IN
  const refreshExpiresIn = pos ? POS_TOKEN_EXPIRES_IN : env.JWT_REFRESH_EXPIRES_IN

  const access_token = jwt.sign(
    {
      sub: user.id,
      sid,
      role: user.role,
      store_id: extras.store_id ?? user.store_id ?? null,
      location_id: extras.location_id ?? user.location_id ?? null,
      store_number: extras.store_number ?? user.store_id_int ?? null,
      location_number: extras.location_number ?? user.location_id_int ?? null,
      tv: user.token_version ?? 0,
      ...posClaims(pos),
      type: "access",
    },
    env.JWT_SECRET,
    { expiresIn: accessExpiresIn }
  )

  const refresh_token = jwt.sign(
    { sub: user.id, sid, tv: user.token_version ?? 0, ...posClaims(pos), type: "refresh" },
    env.JWT_SECRET,
    { expiresIn: refreshExpiresIn }
  )

  return { access_token, refresh_token, expires_in: accessExpiresIn }
}

function refreshExpiry(refreshToken) {
  const { exp } = jwt.decode(refreshToken) || {}
  return exp ? new Date(exp * 1000) : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
}

/**
 * One session row per signed-in device. Tokens carry its id (sid), so logout revokes only
 * this device and a second login no longer overwrites the first device's refresh token.
 */
async function startSession(user, { pos = null, channel = null, meta = {}, transaction } = {}) {
  const session = await UserSession.create(
    {
      user_id: user.id,
      channel: pos ? "pos" : channel,
      device_id: pos?.device_id || null,
      license_id: pos?.license_id || null,
      ip_address: meta.ip || null,
      user_agent: meta.userAgent || null,
      expires_at: new Date(),
    },
    { transaction }
  )
  const tokens = signTokens(user, await tokenClaims(user), pos, session.id)
  await session.update(
    {
      refresh_token_hash: await hashPassword(tokens.refresh_token),
      expires_at: refreshExpiry(tokens.refresh_token),
    },
    { transaction }
  )
  return tokens
}

/** Throws unless the access/refresh token's session is still open. */
export async function assertSessionOpen(payload) {
  if (!payload.sid) throw new UnauthorizedError("Session has ended. Sign in again.")
  const session = await UserSession.findByPk(payload.sid)
  if (!session || session.user_id !== payload.sub || session.revoked_at) {
    throw new UnauthorizedError("Session has ended. Sign in again.")
  }
  if (new Date(session.expires_at) < new Date()) {
    throw new UnauthorizedError("Session has expired. Sign in again.")
  }
  return session
}

export async function issueUserSession(user, meta = {}) {
  const tokens = await startSession(user, { channel: "web", meta })
  return {
    ...tokens,
    user: publicUser(user),
  }
}

async function issueAuthToken(user, type, ttlMs, transaction) {
  await AuthToken.update(
    { used_at: new Date() },
    {
      where: { user_id: user.id, type, used_at: null },
      transaction,
    }
  )

  const token = randomToken()
  await AuthToken.create(
    {
      user_id: user.id,
      type,
      token_hash: hashToken(token),
      expires_at: new Date(Date.now() + ttlMs),
    },
    { transaction }
  )
  return token
}

async function consumeAuthToken(raw, type) {
  const row = await AuthToken.findOne({
    where: {
      token_hash: hashToken(raw),
      type,
      used_at: null,
      expires_at: { [Op.gt]: new Date() },
    },
  })
  if (!row) throw new AppError("Token is invalid or expired", 400)

  const user = await User.findByPk(row.user_id)
  if (!user || !user.is_active) {
    throw new AppError("Token is invalid or expired", 400)
  }

  await row.update({ used_at: new Date() })
  return user
}

function maybeRevealToken(token) {
  return isProduction ? undefined : token
}

// Email is unique per store, so one email can belong to several accounts. The password picks
// the account; if it still matches more than one, the owner has to fix the duplicate.
// A deactivated (suspended) staff account with the right password gets 403 "Account Suspended".
async function findUserByEmailPassword(email, password) {
  const candidates = await User.findAll({ where: { email, deleted_at: null } })
  const matches = []
  let suspended = false
  for (const user of candidates) {
    if (!(await comparePassword(password, user.password))) continue
    if (user.is_active) matches.push(user)
    else suspended = true
  }
  if (!matches.length && suspended) throw new AppError(ACCOUNT_SUSPENDED, 403)
  if (matches.length > 1) {
    throw new ConflictError(
      "This email is linked to more than one store with the same password. Change the password on one of them"
    )
  }
  return matches[0] || null
}

/**
 * POS sign-in only needs credentials. The store must be active, have POS enabled and hold an
 * activated license (devices are bound to the license on POST /licenses/validate).
 */
async function resolveStorePosLicense(user) {
  const store = await Store.findByPk(user.store_id)
  if (!store) throw new UnauthorizedError("Invalid credentials")
  if (!store.is_active) throw new AppError("Store is suspended", 403)
  if (!store.pos_enabled) throw new AppError("POS is disabled for this store", 403)

  const licenses = await StoreLicense.findAll({
    where: { store_id: store.id, status: { [Op.in]: ["active", "trial", "pending"] } },
    order: [["expires_at", "DESC"]],
  })
  for (const license of licenses) {
    if (!["active", "trial"].includes(license.status)) continue
    if (isExpired(license.expires_at)) {
      await license.update({ status: "expired" })
      continue
    }
    return { license_id: license.id, device_id: null }
  }
  if (licenses.some((license) => license.status === "pending")) {
    throw new AppError("License has not been activated", 403)
  }
  throw new AppError("License is not active", 403)
}

// Either identifies the till: device_id is the pos_devices row id, device_uid is the device's own
// stable hardware id (what a POS client knows right after license activation). Unknown/stale
// hints don't fail the login — the till just signs in without a device echoed back.
async function resolveLoginDevice(storeId, { deviceId, deviceUid }) {
  if (!deviceId && !deviceUid) return null
  const where = { store_id: storeId, is_active: true }
  if (deviceId) where.id = deviceId
  else where.device_uid = deviceUid
  return PosDevice.findOne({ where })
}

async function resolveLoginUser(input) {
  const user = await findUserByEmailPassword(input.email, input.password)
  if (!user) throw new UnauthorizedError("Invalid credentials")
  // Only a store admin or manager signs in (and so holds a token); a cashier is checked by PIN
  // on a signed-in till.
  if (user.role === "cashier") {
    throw new AppError("Cashiers do not sign in with email. Verify the cashier by PIN on the till", 403)
  }

  if (input.channel !== "pos") return { user, channel: input.channel }

  if (!STAFF_ROLES.has(user.role)) throw new UnauthorizedError("Invalid credentials")
  await assertStoreLicenseUsable(user.store_id)
  const pos = await resolveStorePosLicense(user)
  const device = await resolveLoginDevice(user.store_id, {
    deviceId: input.device_id,
    deviceUid: input.device_uid,
  })
  if (device) {
    pos.device_id = device.id
    pos.device_uid = device.device_uid
  }
  return { user, channel: "pos", pos }
}

async function verifyCredentials(user, { password }) {
  if (!user || !user.is_active) {
    throw new UnauthorizedError("Invalid credentials")
  }
  const ok = await comparePassword(password, user.password)
  if (!ok) throw new UnauthorizedError("Invalid credentials")
}

/**
 * POS tokens stay valid only while the store's POS is on and its license is active. Tokens
 * issued before login dropped device_uid may still carry a device; that device must be enabled.
 */
export async function assertPosSessionUsable(storeId, { license_id, device_id }, { skipStoreAndLicense = false } = {}) {
  const [store, license, device] = await Promise.all([
    Store.findByPk(storeId, { attributes: ["id", "is_active", "pos_enabled"] }),
    license_id ? StoreLicense.findOne({ where: { id: license_id, store_id: storeId } }) : null,
    device_id ? PosDevice.findOne({ where: { id: device_id, store_id: storeId } }) : null,
  ])
  // Creating an order skips the store / license checks (a sale is always accepted).
  if (!skipStoreAndLicense) {
    if (!store || !store.is_active) throw new UnauthorizedError("Store is suspended")
  }
  if (store && !store.pos_enabled) throw new UnauthorizedError("POS is disabled for this store")
  if (!skipStoreAndLicense) {
    if (!license) throw new UnauthorizedError("POS license not found")
    if (["active", "trial"].includes(license.status) && isExpired(license.expires_at)) {
      await license.update({ status: "expired" })
    }
    if (!["active", "trial"].includes(license.status)) {
      throw new UnauthorizedError(`POS license is ${license.status}`)
    }
  }
  if (device_id && (!device || !device.is_active)) {
    throw new UnauthorizedError("POS device is deactivated")
  }
}

/** Store staff can sign in (dashboard or POS) only while the store license is usable. */
export async function assertStaffLicense(user) {
  if (user?.store_id && STAFF_ROLES.has(user.role)) {
    await assertStoreLicenseUsable(user.store_id)
  }
}

/** A refused sign-in: one entry per account with that email (its store sees it), else a platform one. */
async function auditFailedLogin(input, meta, reason) {
  const accounts = await User.findAll({ where: { email: input.email, deleted_at: null }, limit: 5 })
  for (const user of accounts.length ? accounts : [null]) {
    await writeAudit({
      actor_type: user ? "user" : "system",
      action: "login_failed",
      entity_type: "users",
      entity_id: user?.id,
      store_id: user?.store_id,
      store_id_int: user?.store_id_int,
      location_id: user?.location_id,
      location_id_int: user?.location_id_int,
      user_id: user?.id,
      channel: input.channel,
      ip_address: meta.ip,
      user_agent: meta.userAgent,
      note: `Sign-in with ${input.email} refused: ${reason}`,
    })
  }
}

async function checkLogin(input) {
  const found = await resolveLoginUser(input)
  await verifyCredentials(found.user, input)
  await assertStaffLicense(found.user)
  return found
}

export async function login(input, meta = {}) {
  let found
  try {
    found = await checkLogin(input)
  } catch (err) {
    if (err instanceof AppError) await auditFailedLogin(input, meta, err.message)
    throw err
  }
  const { user, channel, pos } = found

  const last_login_at = new Date()
  const tokens = await startSession(user, { pos, channel, meta })
  await user.update({ last_login_at })
  user.last_login_at = last_login_at

  await writeAudit({
    action: "login",
    entity_type: "users",
    entity_id: user.id,
    store_id: user.store_id,
    store_id_int: user.store_id_int,
    location_id: user.location_id,
    location_id_int: user.location_id_int,
    user_id: user.id,
    channel,
    ip_address: meta.ip,
    user_agent: meta.userAgent,
  })

  return {
    // POS gets a single long-lived `token` (the access_token) — no refresh_token/expires_in in
    // the response, since a 10-year access token never needs renewing. Still generated and
    // tracked server-side via UserSession for revocation; it's just not surfaced here.
    ...(pos ? { token: tokens.access_token } : tokens),
    // POS: the store (with trial / active), location(s) and PIN-switchable staff; the dashboard
    // keeps its fuller store-settings + locations shape from buildStaffSession().
    ...(pos ? await posLoginBody(pos, user) : { user: publicUser(user), ...(await buildStaffSession(user)) }),
  }
}

export async function refreshSession(refreshToken) {
  let payload
  try {
    payload = jwt.verify(refreshToken, env.JWT_SECRET)
  } catch {
    throw new UnauthorizedError("Invalid refresh token")
  }

  if (payload.type !== "refresh") {
    throw new UnauthorizedError("Invalid token type")
  }

  const user = await User.findByPk(payload.sub)
  if (!user || user.deleted_at) throw new UnauthorizedError("Invalid refresh token")
  if (!user.is_active) throw new UnauthorizedError(ACCOUNT_SUSPENDED)

  if ((payload.tv ?? 0) !== (user.token_version ?? 0)) {
    throw new UnauthorizedError("Session has ended")
  }
  await assertStaffLicense(user)

  const session = await assertSessionOpen(payload)
  const match =
    session.refresh_token_hash &&
    (await comparePassword(refreshToken, session.refresh_token_hash))
  if (!match) throw new UnauthorizedError("Invalid refresh token")

  const pos =
    payload.channel === "pos"
      ? { license_id: payload.license_id, device_id: payload.device_id }
      : null
  if (pos) await assertPosSessionUsable(user.store_id, pos)

  // Rotate: the old refresh token stops working once the new one is issued.
  const tokens = signTokens(user, await tokenClaims(user), pos, session.id)
  await session.update({
    refresh_token_hash: await hashPassword(tokens.refresh_token),
    expires_at: refreshExpiry(tokens.refresh_token),
  })
  return {
    ...tokens,
    user: publicUser(user),
    ...(await buildStaffSession(user)),
  }
}

export async function logout(user, meta = {}) {
  // Ends only the session (device) that called logout; other devices stay signed in.
  if (meta.sid) {
    await UserSession.update(
      { revoked_at: new Date(), refresh_token_hash: null },
      { where: { id: meta.sid, user_id: user.id } }
    )
  }
  await writeAudit({
    action: "logout",
    entity_type: "users",
    entity_id: user.id,
    store_id: user.store_id,
    store_id_int: user.store_id_int,
    location_id: user.location_id,
    location_id_int: user.location_id_int,
    user_id: user.id,
    ip_address: meta.ip,
    user_agent: meta.userAgent,
  })

  // Same short id as the login response (the store-level user number).
  return { id: user.user_number ?? null }
}

export async function getMe(user) {
  return {
    user: publicUser(user),
    ...(await buildStaffSession(user)),
  }
}

export async function patchMe(user, fields) {
  const patch = {}
  if (fields.name !== undefined) patch.name = fields.name
  if (fields.phone !== undefined) patch.phone = fields.phone

  if (fields.password) {
    const ok = await comparePassword(fields.current_password, user.password)
    if (!ok) throw new UnauthorizedError("Current password is incorrect")
    patch.password = await hashPassword(fields.password)
  }

  if (fields.pin) {
    if (!STAFF_ROLES.has(user.role) || !user.store_id) {
      throw new AppError("PIN is only for store staff", 400)
    }
    await assertUserPinAvailable(user, fields.pin)
    patch.pin = fields.pin
  }

  try {
    await user.update(patch)
  } catch (err) {
    if (err instanceof UniqueConstraintError) {
      throw new ConflictError(PIN_TAKEN_MESSAGE)
    }
    throw err
  }

  return publicUser(user)
}

export async function registerCustomer(input) {
  const store = await findLiveStoreBySlug(input.store_slug)
  if (!store) throw new AppError("Store not found or not live", 404)

  const email = input.email.toLowerCase()

  return sequelize.transaction(async (transaction) => {
    const taken = await User.findOne({
      where: { store_id: store.id, email },
      transaction,
    })
    if (taken) throw new ConflictError("Email already registered")

    const user = await User.create(
      {
        store_id: store.id,
        store_id_int: store.store_id_int,
        user_number: await nextUserNumber(store.id, transaction),
        location_id: store.default_location_id,
        location_id_int: store.default_location_id_int,
        name: input.name,
        email,
        password: await hashPassword(input.password),
        phone: input.phone,
        role: "customer",
        pin: null,
        is_verified: false,
        is_active: true,
      },
      { transaction }
    )

    await Customer.create(
      {
        store_id: store.id,
        store_id_int: store.store_id_int,
        customer_number: await nextCustomerNumber(store.id, transaction),
        location_id: store.default_location_id,
        user_id: user.id,
        name: input.name,
        email,
        phone: input.phone,
        total_debt: 0,
        remaining_debt: 0,
        debt_notes: null,
        is_active: true,
        ...visibilityFromRecordChannel("web"),
      },
      { transaction }
    )

    const verify_token = await issueAuthToken(
      user,
      "email_verify",
      VERIFY_TTL_MS,
      transaction
    )
    const tokens = await startSession(user, { channel: "web", transaction })

    return {
      ...tokens,
      user: publicUser(user),
      verify_token: maybeRevealToken(verify_token),
    }
  })
}

// Password reset has no password to tell same-email accounts apart, so it still needs the store.
async function resolveUserByStoreScope({ email, store_slug, license_key }) {
  if (license_key) {
    const license = await StoreLicense.findOne({ where: { license_key } })
    if (!license) return null
    return User.findOne({ where: { email, store_id: license.store_id } })
  }

  if (store_slug) {
    const store = await Store.findOne({ where: { slug: store_slug } })
    if (!store) return null
    return User.findOne({ where: { email, store_id: store.id } })
  }

  const matches = await User.findAll({ where: { email } })
  if (matches.length > 1) {
    throw new AppError("store_slug or license_key is required", 400)
  }
  return matches[0] || null
}

export async function forgotPassword(input, meta = {}) {
  const generic = {
    message: "If the account exists, a reset token was issued",
  }

  let user
  try {
    user = await resolveUserByStoreScope({
      email: input.email.toLowerCase(),
      store_slug: input.store_slug,
      license_key: input.license_key,
    })
  } catch (err) {
    if (err instanceof AppError && err.statusCode === 400) throw err
    return generic
  }

  if (!user || !user.is_active) return generic

  const token = await issueAuthToken(user, "password_reset", RESET_TTL_MS)
  await writeAudit({
    action: "update",
    entity_type: "users",
    entity_id: user.id,
    store_id: user.store_id,
    store_id_int: user.store_id_int,
    location_id: user.location_id,
    location_id_int: user.location_id_int,
    user_id: user.id,
    channel: "web",
    ip_address: meta.ip,
    user_agent: meta.userAgent,
    note: `Password reset asked for ${user.name}`,
  })
  await sendPasswordResetEmail(user, token)
  return { ...generic, reset_token: maybeRevealToken(token) }
}

export async function resetPassword(input) {
  const user = await consumeAuthToken(input.token, "password_reset")
  await user.update({
    password: await hashPassword(input.password),
    refresh_token_hash: null,
    token_version: (user.token_version ?? 0) + 1,
  })
  await sendPasswordChangedEmail(user)
  return publicUser(user)
}

export async function verifyEmail(input) {
  const user = await consumeAuthToken(input.token, "email_verify")
  await user.update({ is_verified: true })
  return publicUser(user)
}
