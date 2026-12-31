export const name = "20261231120000-trace-fields"

async function hasColumn(sequelize, table, column) {
  const [rows] = await sequelize.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
    { replacements: [table, column] }
  )
  return rows.length > 0
}

/** The unique index of orders over exactly these columns: its name, or null. */
async function uniqueOn(sequelize, columns) {
  const [rows] = await sequelize.query(
    `SELECT INDEX_NAME AS name, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND NON_UNIQUE = 0 GROUP BY INDEX_NAME`
  )
  return rows.find((row) => row.cols === columns.join(","))?.name || null
}

/*
 * Which till and which person made a change, as the till sent it.
 *   orders.device_uid, audit_logs.device_uid (product create / edit): the computer (text, as in login).
 *   register_sessions.closed_by: who closed the batch (users.id); cashier_id stays who opened it.
 *   payments.client_local_id: the till's own number of the payment (…-8BFAE7-P1).
 *   orders.local_id_scope: '' except on an old till number (ORD-20261231-000001), where it is the time of
 *   the sale: two tills can both have made that number, and the second sale must not be lost.
 */
const COLUMNS = [
  ["orders", "device_uid", "VARCHAR(64) NULL"],
  ["orders", "local_id_scope", "VARCHAR(40) NOT NULL DEFAULT ''"],
  ["payments", "client_local_id", "VARCHAR(128) NULL"],
  ["register_sessions", "closed_by", "CHAR(36) NULL"],
  ["audit_logs", "device_uid", "VARCHAR(64) NULL"],
]
const OLD_KEY = ["store_id", "client_local_id"]
const NEW_KEY = [...OLD_KEY, "local_id_scope"]

export async function up(queryInterface) {
  const sequelize = queryInterface.sequelize
  for (const [table, column, type] of COLUMNS) {
    if (!(await hasColumn(sequelize, table, column))) await sequelize.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  }
  if (!(await uniqueOn(sequelize, NEW_KEY))) await sequelize.query(`CREATE UNIQUE INDEX orders_store_local_id_scope ON orders (${NEW_KEY.join(", ")})`)
  const old = await uniqueOn(sequelize, OLD_KEY)
  if (old) await sequelize.query(`DROP INDEX \`${old}\` ON orders`)
}

export async function down(queryInterface) {
  const sequelize = queryInterface.sequelize
  if (!(await uniqueOn(sequelize, OLD_KEY))) await sequelize.query(`CREATE UNIQUE INDEX orders_store_id_client_local_id ON orders (${OLD_KEY.join(", ")})`)
  const scoped = await uniqueOn(sequelize, NEW_KEY)
  if (scoped) await sequelize.query(`DROP INDEX \`${scoped}\` ON orders`)
  for (const [table, column] of COLUMNS) {
    if (await hasColumn(sequelize, table, column)) await sequelize.query(`ALTER TABLE ${table} DROP COLUMN ${column}`)
  }
}
