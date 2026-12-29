import { UniqueConstraintError } from "sequelize"
import { wholeTransaction } from "../../db/sequelize.js"
import { LocalId } from "../../modules/sync/localId.model.js"
import { AppError } from "../errors/AppError.js"

const MAX = 128

/** The item's local_id (the till's own id for it) as text; null when none was sent. */
export function localIdOf(item) {
  const raw = [item?.local_id, item?.client_local_id, item?.localId].find((value) => value !== undefined && value !== null && value !== "")
  if (raw === undefined) return null
  if (typeof raw !== "string" && typeof raw !== "number") throw new AppError("local_id must be text or a number", 400)
  const value = String(raw).trim()
  if (value.length > MAX) throw new AppError(`local_id is too long (${MAX} characters at most)`, 400)
  return value || null
}

/**
 * Creates one item of a bulk create, once per local_id: the same local_id of this store and kind
 * sent again returns what was saved and create() does not run. Without a local_id it just creates.
 *
 * The local_id and everything create() writes are one transaction: both are saved, or neither (so
 * an item that failed can be sent again). Two of the same at the same moment: the second waits on
 * the unique key, then gets the first one's result.
 *
 * reload(result): the saved record as it is now; when it is gone (deleted since), the result as it
 * was saved is returned — a deleted record is never created again by an old request.
 * Returns { local_id, result }.
 */
export async function createOnce({ storeId, kind, item, create, reload = null }) {
  const local_id = localIdOf(item)
  if (!local_id) return { local_id: null, result: await create() }

  const key = { store_id: storeId, kind, local_id }
  const saved = async () => {
    const row = await LocalId.findOne({ where: key })
    if (!row) return null
    // Some MySQL-compatible servers give a JSON column back as text.
    const result = typeof row.result === "string" ? JSON.parse(row.result) : row.result
    if (!reload) return { local_id, result }
    try {
      return { local_id, result: await reload(result) }
    } catch (err) {
      if ((err.statusCode || err.status) !== 404) throw err
      return { local_id, result }
    }
  }

  const before = await saved()
  if (before) return before

  let claimed = false
  try {
    return await wholeTransaction(async () => {
      const row = await LocalId.create(key)
      claimed = true
      const result = await create()
      await row.update({ result: JSON.parse(JSON.stringify(result)) })
      return { local_id, result }
    })
  } catch (err) {
    // Not claimed + a unique key = another request saved this local_id a moment ago.
    if (claimed || !(err instanceof UniqueConstraintError)) throw err
    const other = await saved()
    if (!other) throw err
    return other
  }
}
