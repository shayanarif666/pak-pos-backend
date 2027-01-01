/*
 * Writes the deleted_items line of a soft delete, in the same transaction as the delete itself: either both
 * are saved or neither. It works by model hooks, so the line has the row exactly as it was before the delete.
 * Only the delete a softDelete() handler is running is recorded: a row that goes with something else (the
 * pay in of a cancelled udhaar payment) is not a line of its own.
 */
import { currentDelete } from "./trashContext.js"
import { DeletedItem } from "./deletedItem.model.js"
import { TRASH_TYPES } from "./trashTypes.js"

// Never put back: a token_version going back would make old tokens work again.
const NOT_KEPT = new Set(["deleted_at", "updated_at", "token_version"])

async function record(model, row, options) {
  const trash = currentDelete()
  const spec = trash && TRASH_TYPES[trash.type]
  if (!spec || spec.model !== model || trash.saved) return
  const at = trash.deleted_at || new Date()
  // The till's own time of an offline delete.
  row.setDataValue("deleted_at", at)
  const before = {}
  for (const field of row.changed() || []) if (!NOT_KEPT.has(field)) before[field] = row.previous(field)
  const open_key = `${trash.type}:${row.id}`
  const { transaction } = options
  await DeletedItem.update({ open_key: null, restored_at: new Date() }, { where: { open_key }, transaction })
  const item = await DeletedItem.create(
    {
      store_id: row.store_id,
      type: trash.type,
      record_id: row.id,
      record_number: row[spec.number] ?? null,
      title: String((await spec.title(row)) || spec.label).slice(0, 255),
      detail: String((await spec.detail?.(row)) || "").slice(0, 500) || null,
      location_id: spec.location ? row[spec.location] || null : null,
      by_location_id: trash.by_location_id,
      deleted_by: trash.staff_id,
      device_uid: trash.device_uid,
      channel: trash.channel,
      deleted_at: at,
      data: { ...trash.data, before, ...(trash.type === "staff" ? { role: row.role } : {}) },
      open_key,
    },
    { transaction }
  )
  trash.saved = { item_id: item.id, number: item.record_number, title: item.title, deleted_at: at }
}

export function registerTrashHooks() {
  for (const model of new Set(Object.values(TRASH_TYPES).map((spec) => spec.model))) {
    if (model.options.paranoid) model.addHook("beforeDestroy", "trash", (row, options) => record(model, row, options))
    else {
      model.addHook("beforeUpdate", "trash", (row, options) => {
        if (row.changed("deleted_at") && row.get("deleted_at")) return record(model, row, options)
      })
    }
  }
}
