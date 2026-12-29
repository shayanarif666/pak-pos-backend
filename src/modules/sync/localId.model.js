import { DataTypes } from "sequelize"
import { sequelize } from "../../db/sequelize.js"
import { createdOnly, uuidCol } from "../../db/columnTypes.js"

/** The till's own id of a bulk-created item (see the migration 20261229120000-local-ids). */
export const LocalId = sequelize.define(
  "LocalId",
  {
    id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
    store_id: uuidCol(false),
    kind: { type: DataTypes.STRING(32), allowNull: false },
    local_id: { type: DataTypes.STRING(128), allowNull: false },
    result: { type: DataTypes.JSON, allowNull: true },
  },
  {
    ...createdOnly,
    tableName: "local_ids",
    indexes: [{ unique: true, fields: ["store_id", "kind", "local_id"] }],
  }
)
