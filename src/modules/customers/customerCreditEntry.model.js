import { DataTypes } from "sequelize"
import { sequelize } from "../../db/sequelize.js"
import { createdOnly, uuidCol, uuidPk } from "../../db/columnTypes.js"
import { catalogChannelVisibilityFields } from "../../db/channelVisibility.js"
import { LEDGER_ENTRY_TYPE } from "../../db/enums.js"

export const CustomerCreditEntry = sequelize.define(
  "CustomerCreditEntry",
  {
    id: uuidPk(),
    store_id: uuidCol(false),
    customer_id: uuidCol(false),
    order_id: uuidCol(true),
    entry_type: { type: DataTypes.ENUM(...LEDGER_ENTRY_TYPE), allowNull: false },
    amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
    due_date: { type: DataTypes.DATEONLY, allowNull: true },
    note: { type: DataTypes.TEXT, allowNull: true },
    created_by: uuidCol(true),
    // CREDIT_ENTRY_KIND; the columns below are a payment's (see the migration 20261229150000-customer-payments).
    kind: { type: DataTypes.STRING(20), allowNull: true },
    payment_number: { type: DataTypes.INTEGER, allowNull: true },
    method: { type: DataTypes.STRING(32), allowNull: true },
    location_id: uuidCol(true),
    device_id: uuidCol(true),
    batch_id: uuidCol(true),
    cash_movement_id: uuidCol(true),
    paid_at: { type: DataTypes.DATE, allowNull: true },
    balance_before: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    balance_after: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    cancelled_at: { type: DataTypes.DATE, allowNull: true },
    cancelled_by: uuidCol(true),
    ...catalogChannelVisibilityFields(),
  },
  { ...createdOnly, tableName: "customer_credit_entries" }
)
