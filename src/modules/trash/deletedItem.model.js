import { DataTypes } from "sequelize"
import { sequelize } from "../../db/sequelize.js"
import { createdOnly, uuidCol, uuidPk } from "../../db/columnTypes.js"

/** One delete, as Recently Deleted shows it. The record itself stays in its own table with deleted_at set. */
export const DeletedItem = sequelize.define(
  "DeletedItem",
  {
    id: uuidPk(),
    store_id: uuidCol(false),
    // A key of TRASH_TYPES (trashTypes.js).
    type: { type: DataTypes.STRING(32), allowNull: false },
    record_id: uuidCol(false),
    record_number: { type: DataTypes.INTEGER, allowNull: true },
    title: { type: DataTypes.STRING(255), allowNull: false },
    detail: { type: DataTypes.STRING(500), allowNull: true },
    // The record's own location; null = it belongs to the whole store.
    location_id: uuidCol(true),
    // Where the person who deleted it works; null = the store admin.
    by_location_id: uuidCol(true),
    deleted_by: uuidCol(true),
    device_uid: { type: DataTypes.STRING(64), allowNull: true },
    channel: { type: DataTypes.STRING(8), allowNull: true },
    deleted_at: { type: DataTypes.DATE, allowNull: false },
    // What the restore needs to put back: { before: { is_active… }, …what the service kept (keepForRestore) }.
    data: { type: DataTypes.JSON, allowNull: true },
    restored_at: { type: DataTypes.DATE, allowNull: true },
    restored_by: uuidCol(true),
    // "type:record_id" while it can be restored, null once it was: one open line per record.
    open_key: { type: DataTypes.STRING(80), allowNull: true },
  },
  { ...createdOnly, tableName: "deleted_items", indexes: [{ unique: true, fields: ["open_key"] }, { fields: ["store_id", "deleted_at"] }] }
)

/** A JSON column as an object (MariaDB gives it back as text). */
export function dataOf(item) {
  if (typeof item.data !== "string") return item.data || {}
  try {
    return JSON.parse(item.data) || {}
  } catch {
    return {}
  }
}
