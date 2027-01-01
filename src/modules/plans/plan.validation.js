import { AppError } from "../../shared/errors/AppError.js"

function requireString(body, key, { max = 255 } = {}) {
  const value = body[key]
  if (typeof value !== "string" || !value.trim()) {
    throw new AppError(`${key} is required`, 400)
  }
  const trimmed = value.trim()
  if (trimmed.length > max) throw new AppError(`${key} is too long`, 400)
  return trimmed
}

function requireCode(body) {
  const code = String(body.code || "").trim()
  if (!code) throw new AppError("code is required", 400)
  if (code.length > 64) throw new AppError("code is too long", 400)
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(code)) {
    throw new AppError(
      "code must start with a letter or number and use only letters, numbers, hyphens, or underscores",
      400
    )
  }
  return code
}

function requireNumber(body, key, { min = 0, integer = false } = {}) {
  if (body[key] === undefined || body[key] === null || body[key] === "") {
    throw new AppError(`${key} is required`, 400)
  }
  const n = Number(body[key])
  if (Number.isNaN(n) || n < min) {
    throw new AppError(`${key} must be a number >= ${min}`, 400)
  }
  if (integer && !Number.isInteger(n)) {
    throw new AppError(`${key} must be an integer`, 400)
  }
  return n
}

function optionalNumber(body, key, { min = 0, integer = false } = {}) {
  if (body[key] === undefined) return undefined
  return requireNumber(body, key, { min, integer })
}

function optionalBool(body, key) {
  if (body[key] === undefined) return undefined
  return Boolean(body[key])
}

export function parseFeatures(value, { required = false } = {}) {
  if (value === undefined) {
    if (required) throw new AppError("features is required", 400)
    return undefined
  }
  if (value === null) return []
  if (!Array.isArray(value)) {
    throw new AppError("features must be an array of strings", 400)
  }
  if (value.length > 50) throw new AppError("features cannot have more than 50 items", 400)

  const seen = new Set()
  const features = []
  for (const item of value) {
    let text = ""
    if (typeof item === "string") text = item.trim()
    else if (item && typeof item === "object") {
      text = String(item.label || item.key || item.name || "").trim()
    } else {
      throw new AppError("each feature must be a string", 400)
    }
    if (!text) continue
    if (text.length > 200) throw new AppError("each feature must be at most 200 characters", 400)
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    features.push(text)
  }
  return features
}

// Plan feature switches (true / false), stored as their own columns.
export const PLAN_FEATURE_FLAGS = [
  "import_export",
  "staff_attendance",
  "email_integration",
  "whatsapp_integration",
  "receipt_customization",
  "barcode_scanning",
  "batch_management",
  "remote_access",
]
const REPORTING_LEVELS = ["basic", "standard", "advanced", "custom"]

/** max_users, reporting_level and the feature switches that were sent. */
function parsePlanFeatureColumns(body) {
  const out = {}
  if (body.max_users !== undefined) {
    out.max_users =
      body.max_users === null || body.max_users === ""
        ? null
        : requireNumber(body, "max_users", { min: 1, integer: true })
  }
  if (body.reporting_level !== undefined) {
    const level = String(body.reporting_level)
    if (!REPORTING_LEVELS.includes(level)) {
      throw new AppError("reporting_level must be basic, standard, advanced or custom", 400)
    }
    out.reporting_level = level
  }
  for (const flag of PLAN_FEATURE_FLAGS) {
    const value = optionalBool(body, flag)
    if (value !== undefined) out[flag] = value
  }
  return out
}

export function parseCreatePlan(body) {
  const fields = {
    code: requireCode(body),
    name: requireString(body, "name"),
    price_pkr: requireNumber(body, "price_pkr", { min: 0 }),
    yearly_price_pkr: requireNumber(body, "yearly_price_pkr", { min: 0 }),
    max_devices: requireNumber(body, "max_devices", { min: 1, integer: true }),
    max_locations: requireNumber(body, "max_locations", { min: 1, integer: true }),
    features: parseFeatures(body.features) ?? [],
    ...parsePlanFeatureColumns(body),
  }
  const is_active = optionalBool(body, "is_active")
  if (is_active !== undefined) fields.is_active = is_active
  return fields
}

export function parsePatchPlan(body) {
  const fields = {}
  if (body.name !== undefined) fields.name = requireString(body, "name")
  const price = optionalNumber(body, "price_pkr", { min: 0 })
  if (price !== undefined) fields.price_pkr = price
  const yearly = optionalNumber(body, "yearly_price_pkr", { min: 0 })
  if (yearly !== undefined) fields.yearly_price_pkr = yearly
  const devices = optionalNumber(body, "max_devices", { min: 1, integer: true })
  if (devices !== undefined) fields.max_devices = devices
  const locations = optionalNumber(body, "max_locations", { min: 1, integer: true })
  if (locations !== undefined) fields.max_locations = locations
  const features = parseFeatures(body.features)
  if (features !== undefined) fields.features = features
  Object.assign(fields, parsePlanFeatureColumns(body))
  const is_active = optionalBool(body, "is_active")
  if (is_active !== undefined) fields.is_active = is_active
  if (!Object.keys(fields).length) throw new AppError("No fields to update", 400)
  return fields
}
