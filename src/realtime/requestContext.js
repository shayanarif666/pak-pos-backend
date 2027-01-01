import { AsyncLocalStorage } from "node:async_hooks"

/*
 * The request a piece of code is running for, without passing it down through every service:
 * publish() reads from it who made a change (the staff member) and on which till (the device in a
 * POS token), so that till can skip its own event. Mounted after the body parsers (they would lose it).
 */
const storage = new AsyncLocalStorage()

export function requestContext(req, res, next) {
  storage.run({ req }, next)
}

/** The current request's own object: { req } and what others keep on it (the audit buffer); null outside one. */
export function currentRequest() {
  return storage.getStore() || null
}

/** Who made what the request saves from here on, and on which computer: { user_id, device_uid } (null = the signed-in user). */
export function changesBy(by) {
  const current = storage.getStore()
  if (current) current.by = by
}

/** Who the current request acts for: the staff member it names (changesBy), else the actor. */
export const actingUserId = (actor) => storage.getStore()?.by?.user_id || actor.id

/** The current request's origin: { deviceId (a POS token's device UUID), actorId }, or nulls. */
export function currentOrigin() {
  const req = storage.getStore()?.req
  const auth = req?.auth
  return {
    deviceId: auth?.channel === "pos" ? auth.device_id || null : null,
    actorId: auth?.id || null,
  }
}
