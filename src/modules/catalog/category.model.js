import { DataTypes } from "sequelize"
import { sequelize } from "../../db/sequelize.js"
import { modelOptions, uuidCol, uuidPk } from "../../db/columnTypes.js"
import { catalogChannelVisibilityFields } from "../../db/channelVisibility.js"
import { DISCOUNT_TYPE, SUPPLIER_LOCATION_SCOPE, TAX_AMOUNT_TYPE } from "../../db/enums.js"

export const Category = sequelize.define(
  "Category",
  {
    id: uuidPk(),
    store_id: uuidCol(false),
    store_id_int: { type: DataTypes.INTEGER, allowNull: false },
    category_number: { type: DataTypes.INTEGER, allowNull: false },
    name: { type: DataTypes.TEXT, allowNull: false },
    slug: { type: DataTypes.STRING(255), allowNull: false },
    parent_category_id: uuidCol(true),
    image_url: { type: DataTypes.TEXT, allowNull: true },
    description: { type: DataTypes.TEXT, allowNull: true },
    tax_type: { type: DataTypes.ENUM(...TAX_AMOUNT_TYPE), allowNull: true },
    tax_value: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    tax_name: { type: DataTypes.STRING(255), allowNull: true },
    discount_type: { type: DataTypes.ENUM(...DISCOUNT_TYPE), allowNull: true },
    discount_value: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    discount_name: { type: DataTypes.STRING(255), allowNull: true },
    is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    sort_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    // "all" = sold at every location; "selected" = only at the locations in category_locations.
    location_scope: { type: DataTypes.ENUM(...SUPPLIER_LOCATION_SCOPE), allowNull: false, defaultValue: "all" },
    ...catalogChannelVisibilityFields(),
    deleted_at: { type: DataTypes.DATE, allowNull: true },
  },
  {
    ...modelOptions,
    tableName: "categories",
    // Soft delete: destroy() sets deleted_at and every query leaves the row out (reports of old sales read it with paranoid: false).
    paranoid: true,
    deletedAt: "deleted_at",
    indexes: [
      { unique: true, fields: ["store_id", "slug"] },
      { unique: true, fields: ["store_id", "category_number"] },
    ],
  }
)
