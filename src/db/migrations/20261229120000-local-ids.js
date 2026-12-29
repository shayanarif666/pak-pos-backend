export const name = "20261229120000-local-ids"

async function hasTable(sequelize, table) {
  const [rows] = await sequelize.query(
    "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?",
    { replacements: [table] }
  )
  return rows.length > 0
}

/*
 * local_ids: the till's own id (local_id) of an item sent to a bulk create, so the same item sent
 * again (its reply was lost) returns what was saved instead of saving it twice.
 *   kind: which create it belongs to (customer, product…) — each has its own ids.
 *   result: what the create returned.
 * Orders, refunds and cash movements keep theirs on their own row (client_local_id).
 */
export async function up(queryInterface) {
  const sequelize = queryInterface.sequelize
  if (await hasTable(sequelize, "local_ids")) return

  const [[storesId]] = await sequelize.query(
    `SELECT CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stores' AND COLUMN_NAME = 'id'`
  )
  const tableCharset = storesId?.collation
    ? `DEFAULT CHARSET=${storesId.charset} COLLATE=${storesId.collation}`
    : "DEFAULT CHARSET=utf8mb4"

  // local_id is compared exactly ("a1" is not "A1").
  await sequelize.query(`
    CREATE TABLE local_ids (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      store_id CHAR(36) NOT NULL,
      kind VARCHAR(32) NOT NULL,
      local_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
      result JSON NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY local_ids_store_kind_local_unique (store_id, kind, local_id),
      CONSTRAINT local_ids_store_fkey FOREIGN KEY (store_id) REFERENCES stores (id) ON DELETE CASCADE
    ) ENGINE=InnoDB ${tableCharset}
  `)
}

export async function down(queryInterface) {
  const sequelize = queryInterface.sequelize
  if (await hasTable(sequelize, "local_ids")) await sequelize.query("DROP TABLE local_ids")
}
