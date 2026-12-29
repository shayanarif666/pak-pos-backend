export const name = "20261229150000-customer-payments"

async function hasColumn(sequelize, table, column) {
  const [rows] = await sequelize.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
    { replacements: [table, column] }
  )
  return rows.length > 0
}

async function hasIndex(sequelize, table, index) {
  const [rows] = await sequelize.query(
    "SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?",
    { replacements: [table, index] }
  )
  return rows.length > 0
}

const TABLE = "customer_credit_entries"

/*
 * Udhaar payments: a payment is a credit entry of the customer's ledger that knows how, where and by
 * whom the money was taken (created_by is the staff member).
 *   kind: null = a sale, a refund or an entry added by hand; else see CREDIT_ENTRY_KIND.
 *   balance_before / balance_after: what the customer owed around the payment (below 0 = advance).
 *   cash_movement_id: the pay in a cash payment made in the drawer.
 * customers.advance: paid more than was owed (remaining_debt never goes below 0).
 */
const COLUMNS = [
  ["kind", "VARCHAR(20) NULL"],
  ["payment_number", "INT NULL"],
  ["method", "VARCHAR(32) NULL"],
  ["location_id", "CHAR(36) NULL"],
  ["device_id", "CHAR(36) NULL"],
  ["batch_id", "CHAR(36) NULL"],
  ["cash_movement_id", "CHAR(36) NULL"],
  ["paid_at", "DATETIME NULL"],
  ["balance_before", "DECIMAL(12,2) NULL"],
  ["balance_after", "DECIMAL(12,2) NULL"],
  ["cancelled_at", "DATETIME NULL"],
  ["cancelled_by", "CHAR(36) NULL"],
]

const INDEXES = [
  ["customer_credit_entries_store_payment_unique", "UNIQUE INDEX", "(store_id, payment_number)"],
  ["customer_credit_entries_store_paid", "INDEX", "(store_id, paid_at)"],
  ["customer_credit_entries_cash_movement", "INDEX", "(cash_movement_id)"],
]

export async function up(queryInterface) {
  const sequelize = queryInterface.sequelize
  for (const [column, type] of COLUMNS) {
    if (!(await hasColumn(sequelize, TABLE, column))) await sequelize.query(`ALTER TABLE ${TABLE} ADD COLUMN ${column} ${type}`)
  }
  for (const [index, type, columns] of INDEXES) {
    if (!(await hasIndex(sequelize, TABLE, index))) await sequelize.query(`ALTER TABLE ${TABLE} ADD ${type} ${index} ${columns}`)
  }
  if (!(await hasColumn(sequelize, "customers", "advance"))) {
    await sequelize.query("ALTER TABLE customers ADD COLUMN advance DECIMAL(12,2) NOT NULL DEFAULT 0")
  }
}

export async function down(queryInterface) {
  const sequelize = queryInterface.sequelize
  if (await hasColumn(sequelize, "customers", "advance")) await sequelize.query("ALTER TABLE customers DROP COLUMN advance")
  // The store_id foreign key may be using one of these indexes: give it its own first.
  if (!(await hasIndex(sequelize, TABLE, "customer_credit_entries_store"))) {
    await sequelize.query(`ALTER TABLE ${TABLE} ADD INDEX customer_credit_entries_store (store_id)`)
  }
  for (const [index] of INDEXES) {
    if (await hasIndex(sequelize, TABLE, index)) await sequelize.query(`ALTER TABLE ${TABLE} DROP INDEX ${index}`)
  }
  for (const [column] of COLUMNS) {
    if (await hasColumn(sequelize, TABLE, column)) await sequelize.query(`ALTER TABLE ${TABLE} DROP COLUMN ${column}`)
  }
}
