import { sequelize } from "../../db/sequelize.js"
import { Counter } from "./counter.model.js"

/**
 * `restartWhenEmpty: { table, storeId }` starts the numbering over at 1 when that store has no
 * rows left in the table (e.g. every category was deleted), instead of continuing after the
 * highest number ever handed out.
 */
export async function getNextSequence(name, transaction, { restartWhenEmpty } = {}) {
  const t = transaction ?? (await sequelize.transaction())
  const ownsTransaction = !transaction

  try {
    await Counter.findOrCreate({
      where: { name },
      defaults: { name, seq: 0 },
      transaction: t,
    })

    if (restartWhenEmpty) {
      // The table name is one of our own constants below, never user input.
      await sequelize.query(
        `UPDATE counters SET seq = LAST_INSERT_ID(
           IF(EXISTS(SELECT 1 FROM ${restartWhenEmpty.table} WHERE store_id = ?), seq + 1, 1)
         ) WHERE name = ?`,
        { replacements: [restartWhenEmpty.storeId, name], transaction: t }
      )
    } else {
      await sequelize.query(
        "UPDATE counters SET seq = LAST_INSERT_ID(seq + 1) WHERE name = ?",
        { replacements: [name], transaction: t }
      )
    }

    const [rows] = await sequelize.query("SELECT LAST_INSERT_ID() AS seq", {
      transaction: t,
    })

    if (ownsTransaction) await t.commit()
    return Number(rows[0].seq)
  } catch (err) {
    if (ownsTransaction) await t.rollback()
    throw err
  }
}

export async function ensureSequenceAtLeast(name, min, transaction) {
  await Counter.findOrCreate({
    where: { name },
    defaults: { name, seq: min },
    transaction,
  })
  await sequelize.query(
    "UPDATE counters SET seq = GREATEST(seq, ?) WHERE name = ?",
    { replacements: [min, name], transaction }
  )
}

export const nextStoreID = (transaction) => getNextSequence("store", transaction)

export const nextPlanNumber = (transaction) => getNextSequence("plan", transaction)

export const nextLocationID = (storeId, transaction) =>
  getNextSequence(`location:${storeId}`, transaction)

export const nextOrderNumber = (storeId, transaction) =>
  getNextSequence(`order:${storeId}`, transaction)

export const nextTransactionNumber = (storeId, transaction) =>
  getNextSequence(`transaction:${storeId}`, transaction, {
    restartWhenEmpty: { table: "payments", storeId },
  })

export const nextReceiptNumber = (storeId, transaction) =>
  getNextSequence(`receipt:${storeId}`, transaction)

export const nextUserNumber = (storeId, transaction) =>
  getNextSequence(`user:${storeId}`, transaction)

export const nextDeviceNumber = (storeId, transaction) =>
  getNextSequence(`device:${storeId}`, transaction)

export const nextStaffSessionNumber = (storeId, transaction) =>
  getNextSequence(`staff_session:${storeId}`, transaction, {
    restartWhenEmpty: { table: "staff_sessions", storeId },
  })

export const nextSessionNumber = (storeId, transaction) =>
  getNextSequence(`register_session:${storeId}`, transaction, {
    restartWhenEmpty: { table: "register_sessions", storeId },
  })

export const nextCategoryNumber = (storeId, transaction) =>
  getNextSequence(`category:${storeId}`, transaction, {
    restartWhenEmpty: { table: "categories", storeId },
  })

export const nextProductNumber = (storeId, transaction) =>
  getNextSequence(`product:${storeId}`, transaction, {
    restartWhenEmpty: { table: "products", storeId },
  })

export const nextOfferNumber = (storeId, transaction) =>
  getNextSequence(`offer:${storeId}`, transaction, {
    restartWhenEmpty: { table: "offers", storeId },
  })

export const nextOrderDiscountNumber = (storeId, transaction) =>
  getNextSequence(`order_discount:${storeId}`, transaction, {
    restartWhenEmpty: { table: "order_discounts", storeId },
  })

export const nextBulkNumber = (storeId, transaction) =>
  getNextSequence(`bulk:${storeId}`, transaction, {
    restartWhenEmpty: { table: "bulk_discounts", storeId },
  })

export const nextBundleNumber = (storeId, transaction) =>
  getNextSequence(`bundle:${storeId}`, transaction, {
    restartWhenEmpty: { table: "bundle_discounts", storeId },
  })

export const nextSurchargeNumber = (storeId, transaction) =>
  getNextSequence(`surcharge:${storeId}`, transaction, {
    restartWhenEmpty: { table: "payment_method_surcharges", storeId },
  })

export const nextTaxNumber = (storeId, transaction) =>
  getNextSequence(`tax:${storeId}`, transaction, {
    restartWhenEmpty: { table: "store_taxes", storeId },
  })

export const nextSupplierNumber = (storeId, transaction) =>
  getNextSequence(`supplier:${storeId}`, transaction, {
    restartWhenEmpty: { table: "suppliers", storeId },
  })

export const nextSupplierLedgerNumber = (supplierId, transaction) =>
  getNextSequence(`supplier_ledger:${supplierId}`, transaction)

export const nextCashMovementNumber = (storeId, transaction) =>
  getNextSequence(`cash_movement:${storeId}`, transaction)

export const nextCustomerPaymentNumber = (storeId, transaction) =>
  getNextSequence(`customer_payment:${storeId}`, transaction)

export const nextStockMovementNumber = (storeId, transaction) =>
  getNextSequence(`stock_movement:${storeId}`, transaction)

/** Lot numbers run 1, 2, 3… per product (or variant). */
export const nextStockLotNumber = (productId, transaction) =>
  getNextSequence(`stock_lot:${productId}`, transaction)

export const nextStockTransferNumber = (storeId, transaction) =>
  getNextSequence(`stock_transfer:${storeId}`, transaction)

export const nextCustomerNumber = (storeId, transaction) =>
  getNextSequence(`customer:${storeId}`, transaction, {
    restartWhenEmpty: { table: "customers", storeId },
  })

export const nextOrderRefundNumber = (storeId, transaction) =>
  getNextSequence(`order_refund:${storeId}`, transaction)

export const nextOrderRefundItemNumber = (refundId, transaction) =>
  getNextSequence(`order_refund_item:${refundId}`, transaction)
