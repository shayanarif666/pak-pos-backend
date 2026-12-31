/** The computer a request names (device_uid, 14 digits as in login): kept as text, null when not sent. */
export function deviceUidOf(...bodies) {
  for (const body of bodies) {
    const value = body?.device_uid ?? body?.deviceUid
    if (value === undefined || value === null || typeof value === "object") continue
    const text = String(value).trim()
    if (text) return text.slice(0, 64)
  }
  return null
}

const OLD_TILL_NUMBER = /^ORD-\d{8}-\d+$/i

/**
 * Older tills count their sales themselves (ORD-20261231-000001), so two tills can make the same
 * number: such a sale is told apart by its time too. '' = the number alone is enough.
 */
export function localIdScope(localId, placedAt) {
  return localId && OLD_TILL_NUMBER.test(localId) && placedAt ? new Date(placedAt).toISOString() : ""
}
