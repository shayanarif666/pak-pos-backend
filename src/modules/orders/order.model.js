import { DataTypes } from "sequelize"
import { sequelize } from "../../db/sequelize.js"
import { modelOptions, uuidCol, uuidPk } from "../../db/columnTypes.js"
import { visibilityFlagFields } from "../../db/channelVisibility.js"
import {
  DISCOUNT_TYPE,
  ORDER_CHANNEL,
  ORDER_PAYMENT_STATUS,
  ORDER_STATUS,
  PAYMENT_METHOD,
} from "../../db/enums.js"

export const Order = sequelize.define(
  "Order",
  {
    id: uuidPk(),
    store_id: uuidCol(false),
    store_id_int: { type: DataTypes.INTEGER, allowNull: false },
    location_id: uuidCol(true),
    location_id_int: { type: DataTypes.INTEGER, allowNull: true },
    channel: { type: DataTypes.ENUM(...ORDER_CHANNEL), allowNull: false },
    ...visibilityFlagFields(),
    is_custom: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    // Rung up with offer_exempt: no offer applied to any line.
    offer_exempt: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    // No tax / no discount on the whole order; the order discount { id, name, type, value } and the bundles used.
    tax_exempt: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    discount_exempt: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    order_discount: { type: DataTypes.JSON, allowNull: true },
    bundles: { type: DataTypes.JSON, allowNull: true },
    order_number: { type: DataTypes.INTEGER, allowNull: false },
    cashier_id: uuidCol(true),
    customer_id: uuidCol(true),
    register_session_id: uuidCol(true),
    client_local_id: { type: DataTypes.STRING(255), allowNull: true },
    // '' except on an old till number (ORD-…), where it is the sale's time (see localIdScope).
    local_id_scope: { type: DataTypes.STRING(40), allowNull: false, defaultValue: "" },
    // The computer that made the sale, as the till sent it.
    device_uid: { type: DataTypes.STRING(64), allowNull: true },
    // The number printed on the till receipt (offline), as the POS sent it.
    local_receipt_number: { type: DataTypes.STRING(64), allowNull: true },
    gross_amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    line_discount_amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    subtotal: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    is_order_discounted: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    },
    order_discount_type: { type: DataTypes.ENUM(...DISCOUNT_TYPE), allowNull: true },
    discount_amount: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      defaultValue: 0,
    },
    coupon_id: uuidCol(true),
    coupon_code: { type: DataTypes.STRING(64), allowNull: true },
    coupon_discount_amount: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      defaultValue: 0,
    },
    tax_amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    sales_tax_rate: { type: DataTypes.DECIMAL(5, 2), allowNull: true },
    sales_tax_amount: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      defaultValue: 0,
    },
    product_tax_amount: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      defaultValue: 0,
    },
    category_tax_amount: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      defaultValue: 0,
    },
    payment_gst_amount: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      defaultValue: 0,
    },
    fbr_invoice_enabled: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    },
    fbr_tax_amount: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      defaultValue: 0,
    },
    tax_breakdown: { type: DataTypes.JSON, allowNull: true },
    shipping_fee: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      defaultValue: 0,
    },
    total_amount: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      defaultValue: 0,
    },
    cost_total: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    payment_method: { type: DataTypes.ENUM(...PAYMENT_METHOD), allowNull: false },
    payment_status: {
      type: DataTypes.ENUM(...ORDER_PAYMENT_STATUS),
      allowNull: false,
      defaultValue: "pending",
    },
    shipping_address: { type: DataTypes.TEXT, allowNull: true },
    order_status: {
      type: DataTypes.ENUM(...ORDER_STATUS),
      allowNull: false,
      defaultValue: "pending",
    },
    amount_paid: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      defaultValue: 0,
    },
    change_due: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    void_reason: { type: DataTypes.TEXT, allowNull: true },
    voided_by: uuidCol(true),
    cancel_reason: { type: DataTypes.TEXT, allowNull: true },
    cancelled_by: uuidCol(true),
    placed_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    synced_at: { type: DataTypes.DATE, allowNull: true },
  },
  {
    ...modelOptions,
    tableName: "orders",
    indexes: [
      { unique: true, fields: ["store_id", "order_number"] },
      { unique: true, fields: ["store_id", "client_local_id", "local_id_scope"], name: "orders_store_local_id_scope" },
      { fields: ["store_id", "placed_at"] },
      { fields: ["store_id", "location_id", "channel", "order_status"] },
    ],
  }
)
