import { currentRequest } from "../../realtime/requestContext.js"

/** The delete being done by the current request (softDelete.js); null when there is none. */
export const currentDelete = () => currentRequest()?.trash || null

/**
 * Called by a service before it deletes: what the restore will need and the row will no longer say (the
 * lots a movement moved, the variants deleted with their product…). Nothing happens outside a delete.
 */
export function keepForRestore(data) {
  const trash = currentDelete()
  if (trash) Object.assign(trash.data, data)
}
