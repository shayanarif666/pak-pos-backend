export const name = "20261220130000-customer-soft-delete"

async function hasColumn(sequelize, table, column) {
  const [rows] = await sequelize.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
    { replacements: [table, column] }
  )
  return rows.length > 0
}

/*
 * customers.deleted_at: DELETE /customers/:id is a soft delete (the row, its sales and its udhaar
 * ledger stay; the customer leaves every list and the POS).
 */
export async function up(queryInterface) {
  const sequelize = queryInterface.sequelize
  if (await hasColumn(sequelize, "customers", "deleted_at")) return
  await sequelize.query("ALTER TABLE customers ADD COLUMN deleted_at DATETIME NULL")
}

export async function down(queryInterface) {
  const sequelize = queryInterface.sequelize
  if (!(await hasColumn(sequelize, "customers", "deleted_at"))) return
  await sequelize.query("ALTER TABLE customers DROP COLUMN deleted_at")
}
