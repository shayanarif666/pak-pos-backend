export const name = "20261220120000-transfer-stock-out"

async function hasColumn(sequelize, table, column) {
  const [rows] = await sequelize.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
    { replacements: [table, column] }
  )
  return rows.length > 0
}

/*
 * stock_transfer_items.stock_out_at: a transfer now takes its stock off the source the moment it is
 * created (on the way = no longer on the source's shelf) and puts it back when the line is cancelled.
 * The column says when the qty left; lines of older transfers keep null and still move their stock
 * when the destination receives them.
 */
export async function up(queryInterface) {
  const sequelize = queryInterface.sequelize
  if (await hasColumn(sequelize, "stock_transfer_items", "stock_out_at")) return
  await sequelize.query("ALTER TABLE stock_transfer_items ADD COLUMN stock_out_at DATETIME NULL AFTER lots")
}

export async function down(queryInterface) {
  const sequelize = queryInterface.sequelize
  if (!(await hasColumn(sequelize, "stock_transfer_items", "stock_out_at"))) return
  await sequelize.query("ALTER TABLE stock_transfer_items DROP COLUMN stock_out_at")
}
