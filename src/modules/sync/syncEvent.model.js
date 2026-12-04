import { DataTypes } from "sequelize"
import { sequelize } from "../../db/sequelize.js"
import { createdOnly, uuidCol } from "../../db/columnTypes.js"

/** Real-time sync: one change a till must hear about (see the migration 20261207120000-sync-events). */
export const SyncEvent = sequelize.define(
  "SyncEvent",
  {
    id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
    store_id: uuidCol(false),
    seq: { type: DataTypes.INTEGER, allowNull: false },
    type: { type: DataTypes.STRING(64), allowNull: false },
    action: { type: DataTypes.STRING(16), allowNull: false, defaultValue: "updated" },
    location_id: uuidCol(true),
    location_id_int: { type: DataTypes.INTEGER, allowNull: true },
    ids: { type: DataTypes.JSON, allowNull: true },
    data: { type: DataTypes.JSON, allowNull: true },
    origin_device_id: uuidCol(true),
    origin_device_number: { type: DataTypes.INTEGER, allowNull: true },
    actor_id: uuidCol(true),
    // With milliseconds (DATETIME(3)): the socket message and GET /sync/events give the same "at".
    created_at: { type: DataTypes.DATE(3), allowNull: false, defaultValue: DataTypes.NOW },
  },
  {
    ...createdOnly,
    tableName: "sync_events",
    indexes: [{ unique: true, fields: ["store_id", "seq"] }],
  }
)
