import { DataTypes } from "sequelize"
import { sequelize } from "../../db/sequelize.js"
import { modelOptions, uuidCol, uuidPk } from "../../db/columnTypes.js"
import { saleChannelVisibilityFields } from "../../db/channelVisibility.js"
import { PAYMENT_METHOD, PAYMENT_ROW_STATUS } from "../../db/enums.js"
import { nextTransactionNumber } from "../../shared/utils/counter.util.js"

export const Payment = sequelize.define(
  "Payment",
  {
    id: uuidPk(),
    store_id: uuidCol(false),
    store_id_int: { type: DataTypes.INTEGER, allowNull: false },
    location_id: uuidCol(true),
    location_id_int: { type: DataTypes.INTEGER, allowNull: true },
    order_id: uuidCol(false),
    // Per-store sequence (1, 2, 3...) — the transaction id the POS sees. Set on create.
    transaction_number: { type: DataTypes.INTEGER, allowNull: true },
    // The till's own number of the payment (the order's number and -P1, -P2…).
    client_local_id: { type: DataTypes.STRING(128), allowNull: true },
    ...saleChannelVisibilityFields(),
    method: { type: DataTypes.ENUM(...PAYMENT_METHOD), allowNull: false },
    amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
    // The old payment surcharge in amount (0 since a tax has its own rate per payment method).
    tax_amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    // The part of amount that is the goods' tax; null = not known (older sales).
    line_tax_amount: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    currency: { type: DataTypes.STRING(16), allowNull: false, defaultValue: "PKR" },
    status: {
      type: DataTypes.ENUM(...PAYMENT_ROW_STATUS),
      allowNull: false,
      defaultValue: "initiated",
    },
    gateway_transaction_id: { type: DataTypes.STRING(255), allowNull: true },
    idempotency_key: { type: DataTypes.STRING(255), allowNull: true },
    raw_payload: { type: DataTypes.JSON, allowNull: true },
    paid_at: { type: DataTypes.DATE, allowNull: true },
    failure_reason: { type: DataTypes.TEXT, allowNull: true },
  },
  {
    ...modelOptions,
    tableName: "payments",
    indexes: [
      { unique: true, fields: ["store_id", "gateway_transaction_id"] },
      { unique: true, fields: ["store_id", "transaction_number"] },
    ],
  }
)

// Every payment (POS sale, web order, added payment) gets the store's next transaction number.
Payment.addHook("beforeCreate", async (payment, options) => {
  if (payment.transaction_number == null) {
    payment.transaction_number = await nextTransactionNumber(payment.store_id, options.transaction)
  }
})
