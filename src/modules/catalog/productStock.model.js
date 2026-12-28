import { DataTypes } from "sequelize"
import { sequelize } from "../../db/sequelize.js"
import { catalogChannelVisibilityFields } from "../../db/channelVisibility.js"
import { modelOptions, uuidCol, uuidPk } from "../../db/columnTypes.js"

export const ProductStock = sequelize.define(
  "ProductStock",
  {
    id: uuidPk(),
    store_id: uuidCol(false),
    store_id_int: { type: DataTypes.INTEGER, allowNull: false },
    location_id: uuidCol(false),
    location_id_int: { type: DataTypes.INTEGER, allowNull: false },
    product_id: uuidCol(false),
    qty: { type: DataTypes.DECIMAL(12, 4), allowNull: false, defaultValue: 0 },
    // How many of qty are loose units; the rest are in sealed packs (see packSplit.util.js).
    // null = not a pack product, or not split yet: what does not fill a pack is loose.
    loose_qty: { type: DataTypes.DECIMAL(12, 4), allowNull: true },
    // Units sold so far at this location (sales add, refunds take back).
    unit_sold: { type: DataTypes.DECIMAL(12, 4), allowNull: false, defaultValue: 0 },
    low_stock_threshold: { type: DataTypes.DECIMAL(12, 4), allowNull: true },
    expiry_date: { type: DataTypes.DATEONLY, allowNull: true },
    // Soft delete from Product Stock & Expiry (qty is 0 by then). Not paranoid: the row is kept
    // (one per product and location) and a later stock movement clears this again.
    deleted_at: { type: DataTypes.DATE, allowNull: true },
    ...catalogChannelVisibilityFields(),
  },
  {
    ...modelOptions,
    tableName: "product_stocks",
    indexes: [
      { unique: true, fields: ["location_id", "product_id"] },
      { fields: ["store_id", "location_id"] },
      { fields: ["location_id", "qty"] },
    ],
  }
)
