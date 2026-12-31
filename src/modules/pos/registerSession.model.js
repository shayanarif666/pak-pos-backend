import { DataTypes } from "sequelize"
import { sequelize } from "../../db/sequelize.js"
import { modelOptions, uuidCol, uuidPk } from "../../db/columnTypes.js"
import { REGISTER_SESSION_STATUS } from "../../db/enums.js"

export const RegisterSession = sequelize.define(
  "RegisterSession",
  {
    id: uuidPk(),
    store_id: uuidCol(false),
    store_id_int: { type: DataTypes.INTEGER, allowNull: false },
    session_number: { type: DataTypes.INTEGER, allowNull: false },
    location_id: uuidCol(false),
    location_id_int: { type: DataTypes.INTEGER, allowNull: false },
    cashier_id: uuidCol(false),
    // The till the batch was opened on, and the one it was closed on.
    device_id: uuidCol(true),
    close_device_id: uuidCol(true),
    // Who closed it (a manager may close a cashier's batch); cashier_id is who opened it.
    closed_by: uuidCol(true),
    // A batch (cash drawer): open from batch opening until batch closing.
    status: {
      type: DataTypes.ENUM(...REGISTER_SESSION_STATUS),
      allowNull: false,
      defaultValue: "open",
    },
    // The staff session (clock in) this batch was opened during, if any.
    staff_session_id: uuidCol(true),
    opening_cash: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
    cash_in: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    cash_out: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    cash_sales: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    card_sales: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    jazzcash_sales: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    easypaisa_sales: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    total_sales: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    net_sales: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    expected_cash: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    note_5000_count: { type: DataTypes.INTEGER, allowNull: true },
    note_1000_count: { type: DataTypes.INTEGER, allowNull: true },
    note_500_count: { type: DataTypes.INTEGER, allowNull: true },
    note_100_count: { type: DataTypes.INTEGER, allowNull: true },
    note_50_count: { type: DataTypes.INTEGER, allowNull: true },
    note_20_count: { type: DataTypes.INTEGER, allowNull: true },
    coins_total: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    counted_cash: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    closing_cash: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    cash_variance: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    note: { type: DataTypes.TEXT, allowNull: true },
    opened_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    closed_at: { type: DataTypes.DATE, allowNull: true },
    deleted_at: { type: DataTypes.DATE, allowNull: true },
  },
  {
    ...modelOptions,
    tableName: "register_sessions",
    // Soft delete: destroy() sets deleted_at and every query leaves the row out.
    paranoid: true,
    deletedAt: "deleted_at",
    indexes: [
      { fields: ["store_id", "location_id", "status"] },
      { unique: true, fields: ["store_id", "session_number"] },
    ],
  }
)
