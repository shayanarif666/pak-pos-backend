import { logger } from "../../config/logger.js"
import { AuditLog } from "../../modules/audit/auditLog.model.js"

const SENSITIVE_KEY =
  /password|passwd|(^|_)pin($|_)|license_key|refresh_token|access_token|verify_token|reset_token|secret|authorization|token|api_key|private_key|card_number|cvv|credit_card/i

export const isSensitiveKey = (key) => SENSITIVE_KEY.test(key)

export function redactAuditPayload(value) {
  if (value == null) return value
  if (Array.isArray(value)) return value.map(redactAuditPayload)
  if (typeof value !== "object" || value instanceof Date) return value
  const out = {}
  for (const [key, child] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : redactAuditPayload(child)
  }
  return out
}

/** The columns a patch really changes: { before_data, after_data } for writeAudit(). Call it before saving. */
export function changesOf(row, patch) {
  const text = (value) => {
    if (value === null || value === undefined || value === "") return null
    if (value instanceof Date) return value.toISOString()
    return typeof value !== "boolean" && !Number.isNaN(Number(value)) ? Number(value) : value
  }
  const before_data = {}
  const after_data = {}
  for (const key of Object.keys(patch)) {
    const before = text(row[key])
    const after = text(patch[key])
    if (before === after) continue
    before_data[key] = before
    after_data[key] = after
  }
  return { before_data, after_data }
}

function auditRow(fields) {
  return {
    actor_type: fields.actor_type || "user",
    action: fields.action,
    entity_type: fields.entity_type,
    entity_id: fields.entity_id || null,
    store_id: fields.store_id || null,
    store_id_int: fields.store_id_int ?? null,
    location_id: fields.location_id || null,
    location_id_int: fields.location_id_int ?? null,
    device_id: fields.device_id || null,
    device_uid: fields.device_uid || null,
    user_id: fields.user_id || null,
    channel: fields.channel || null,
    ip_address: fields.ip_address || null,
    user_agent: fields.user_agent || null,
    note: fields.note || null,
    before_data: fields.before_data ? redactAuditPayload(fields.before_data) : null,
    after_data: fields.after_data ? redactAuditPayload(fields.after_data) : null,
    ...(fields.created_at ? { created_at: fields.created_at } : {}),
  }
}

// What was audited is already done, so a failure here never fails the request: it is logged.
const report = (fields, err) => logger.error(`Audit "${fields.action} ${fields.entity_type}" not saved: ${err.message}`)

export async function writeAudit(fields, options = {}) {
  try {
    await AuditLog.create(auditRow(fields), options)
  } catch (err) {
    if (err?.name !== "SequelizeForeignKeyConstraintError") return report(fields, err)
    // The store, person, location or till it names is gone (data wiped): keep the entry without them.
    try {
      await AuditLog.create({ ...auditRow(fields), store_id: null, location_id: null, device_id: null, user_id: null }, options)
    } catch (again) {
      report(fields, again)
    }
  }
}

/** Many entries at once, outside any transaction. */
export async function writeAudits(list) {
  for (let i = 0; i < list.length; i += 100) {
    const part = list.slice(i, i + 100)
    try {
      await AuditLog.bulkCreate(part.map(auditRow), { transaction: null })
    } catch {
      // One bad row must not cost the others.
      for (const fields of part) await writeAudit(fields, { transaction: null })
    }
  }
}
