export const name = "20261230120000-tax-method-values"

async function hasColumn(sequelize, table, column) {
  const [rows] = await sequelize.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
    { replacements: [table, column] }
  )
  return rows.length > 0
}

/*
 * One tax, whatever the customer pays with: a store tax has a rate per payment method, instead of a
 * payment surcharge added on top of the tax.
 *   store_taxes.method_values: { card: 8, raast: 8 }; a method not in it pays value (the cash rate).
 *   payments.line_tax_amount: the part of the payment that is the goods' tax (null = not known, older
 *   sales). payments.tax_amount stays what it was: the old payment surcharge.
 */
const COLUMNS = [
  ["store_taxes", "method_values", "JSON NULL"],
  ["payments", "line_tax_amount", "DECIMAL(12,2) NULL"],
]

export async function up(queryInterface) {
  const sequelize = queryInterface.sequelize
  for (const [table, column, type] of COLUMNS) {
    if (!(await hasColumn(sequelize, table, column))) await sequelize.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  }
}

export async function down(queryInterface) {
  const sequelize = queryInterface.sequelize
  for (const [table, column] of COLUMNS) {
    if (await hasColumn(sequelize, table, column)) await sequelize.query(`ALTER TABLE ${table} DROP COLUMN ${column}`)
  }
}
