export const name = "20261228100000-stock-loose-qty"

async function hasColumn(sequelize, table, column) {
  const [rows] = await sequelize.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
    { replacements: [table, column] }
  )
  return rows.length > 0
}

/*
 * product_stocks.loose_qty: how many of a pack product's units (qty) are loose; the rest are in
 * sealed packs. null = not split yet (stock from before this column, or not a pack product): the
 * units left over after whole packs count as loose, as every screen showed until now, so existing
 * rows need no change.
 */
export async function up(queryInterface) {
  const sequelize = queryInterface.sequelize
  if (await hasColumn(sequelize, "product_stocks", "loose_qty")) return
  await sequelize.query("ALTER TABLE product_stocks ADD COLUMN loose_qty DECIMAL(12,4) NULL AFTER qty")
}

export async function down(queryInterface) {
  const sequelize = queryInterface.sequelize
  if (!(await hasColumn(sequelize, "product_stocks", "loose_qty"))) return
  await sequelize.query("ALTER TABLE product_stocks DROP COLUMN loose_qty")
}
