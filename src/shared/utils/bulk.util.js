import { AppError } from "../errors/AppError.js"
import { batchEvents } from "../../realtime/publish.js"
import { failedRow } from "./errorText.util.js"
import { createOnce } from "./localId.util.js"

export function extractBulkItems(body) {
  const items = Array.isArray(body) ? body : body?.items
  if (!Array.isArray(items) || items.length === 0) {
    throw new AppError("Send a non-empty items array", 400)
  }
  return items
}

export async function runBulk(items, handler) {
  // Real-time sync: the items' events go out merged (one per kind), not one per item.
  return batchEvents(() => runItems(items, handler))
}

/**
 * runBulk for a bulk create whose items may carry a local_id (the till's own id): one sent again
 * returns the saved record instead of a second one (createOnce). kind: what is created.
 * local_ids: the local_id of each created row, in order (null when none was sent).
 */
export async function runBulkOnce(items, { storeId, kind, create, reload }) {
  const data = await runBulk(items, (item, index) => createOnce({ storeId, kind, item, create: () => create(item, index), reload }))
  return { ...data, created: data.created.map((row) => row.result), local_ids: data.created.map((row) => row.local_id) }
}

/** The reply rows with the local_id each was sent with (null = none). */
export const withLocalIds = (rows, localIds) => rows.map((row, index) => ({ ...row, local_id: localIds[index] ?? null }))

async function runItems(items, handler) {
  const created = []
  const failed = []
  for (let i = 0; i < items.length; i += 1) {
    try {
      if (items[i] === null || items[i] === undefined) throw new AppError("Each item must be an object", 400)
      created.push(await handler(items[i], i))
    } catch (err) {
      failed.push({ index: i, ...failedRow(err) })
    }
  }
  return {
    created,
    failed,
    created_count: created.length,
    failed_count: failed.length,
  }
}

export function bulkStatus(result) {
  return result.failed_count ? 200 : 201
}

/**
 * POS reply for a bulk request: data = the created rows (POS shape). Rows that failed are listed
 * in failed[] ({ index, message, status }) so the till can see why; when every row failed the
 * reply is an error with the first failure's message and status.
 */
export function posBulkResponse(res, result, message, created) {
  if (result.created_count === 0 && result.failed_count > 0) {
    const first = result.failed[0]
    return res.status(first.status || 400).json({
      success: false,
      message: first.message,
      data: [],
      failed: result.failed,
    })
  }
  return res.status(bulkStatus(result)).json({
    success: true,
    message,
    data: created,
    ...(result.failed_count ? { failed: result.failed } : {}),
  })
}
