import { AppError } from "../../shared/errors/AppError.js"
import { CUSTOMER_PAYMENT_METHOD } from "../../db/enums.js"
import { localIdOf } from "../../shared/utils/localId.util.js"

const MAX_AMOUNT = 9999999999.99
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const present = (value) => value !== undefined && value !== null && String(value).trim() !== ""
const firstOf = (item, keys) => keys.map((key) => item?.[key]).find(present)

function ref(item, keys, label, required = false) {
  const raw = firstOf(item, keys)
  if (raw === undefined) {
    if (required) throw new AppError(`${label} is required`, 400)
    return null
  }
  const text = String(raw).trim()
  if (!/^[1-9][0-9]*$/.test(text) && !UUID_RE.test(text)) throw new AppError(`${label} must be a number (1, 2, 3…) or a UUID`, 400)
  return text
}

function amountOf(raw) {
  const value = present(raw) && typeof raw !== "boolean" ? Math.round(Number(raw) * 100) / 100 : NaN
  if (Number.isNaN(value) || value <= 0) throw new AppError("amount must be a number above 0", 400)
  if (value > MAX_AMOUNT) throw new AppError("amount is too large", 400)
  return value
}

function methodOf(raw) {
  if (!present(raw)) throw new AppError("method is required", 400)
  const method = String(raw).trim().toLowerCase().replace(/[\s-]+/g, "_")
  if (method === "mixed") throw new AppError("A payment has one method: send each part as its own item", 400)
  if (!CUSTOMER_PAYMENT_METHOD.includes(method)) throw new AppError(`method must be one of: ${CUSTOMER_PAYMENT_METHOD.join(", ")}`, 400)
  return method
}

function dateOf(raw) {
  if (!present(raw)) return null
  const at = new Date(raw)
  if (Number.isNaN(at.getTime())) throw new AppError("paid_at must be a date-time", 400)
  return at
}

function noteOf(raw) {
  if (!present(raw)) return null
  const text = String(raw).trim()
  if (text.length > 2000) throw new AppError("note is too long (2000 characters at most)", 400)
  return text
}

/**
 * One item of POST /customers/payments/bulk. local_id is required here: a payment saved twice takes
 * the customer's money twice. Fields it does not know are ignored.
 */
export function parseCustomerPayment(item) {
  if (!localIdOf(item)) throw new AppError("local_id is required", 400)
  return {
    customer_id: ref(item, ["customer_id", "customerId"], "customer_id", true),
    amount: amountOf(item.amount),
    method: methodOf(firstOf(item, ["method", "payment_method", "paymentMethod"])),
    paid_at: dateOf(firstOf(item, ["paid_at", "paidAt"])),
    note: noteOf(item.note),
    staff_id: ref(item, ["staff_id", "staffId"], "staff_id"),
    batch_id: ref(item, ["batch_id", "batchId"], "batch_id"),
    device_id: ref(item, ["device_id", "deviceId"], "device_id"),
    location_id: item.location_id || null,
  }
}
