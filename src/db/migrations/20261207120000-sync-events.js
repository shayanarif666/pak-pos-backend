export const name = "20261207120000-sync-events"

async function hasTable(sequelize, table) {
  const [rows] = await sequelize.query(
    "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?",
    { replacements: [table] }
  )
  return rows.length > 0
}

/*
 * sync_events: real-time sync. One row per change a till must hear about ("products 5 and 7
 * changed", "stock at location 2 changed"). seq = 1, 2, 3… per store, with no gaps: a till keeps the
 * last seq it handled and asks GET /sync/events?after=<seq> for what came after. Rows are "thin":
 * the type and the ids, never the data itself; the till fetches the rows again through the normal
 * APIs. Kept 14 days (server.js sweep); a till further behind than that does a full sync (reset).
 *   location_id: the location the change belongs to (stock); null = the whole store.
 *   origin_device_id: the till that made the change (it skips its own events).
 */
export async function up(queryInterface) {
  const sequelize = queryInterface.sequelize
  if (await hasTable(sequelize, "sync_events")) return

  const [[storesId]] = await sequelize.query(
    `SELECT CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stores' AND COLUMN_NAME = 'id'`
  )
  const tableCharset = storesId?.collation
    ? `DEFAULT CHARSET=${storesId.charset} COLLATE=${storesId.collation}`
    : "DEFAULT CHARSET=utf8mb4"

  await sequelize.query(`
    CREATE TABLE sync_events (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      store_id CHAR(36) NOT NULL,
      seq INT NOT NULL,
      type VARCHAR(64) NOT NULL,
      action VARCHAR(16) NOT NULL DEFAULT 'updated',
      location_id CHAR(36) NULL,
      location_id_int INT NULL,
      ids JSON NULL,
      data JSON NULL,
      origin_device_id CHAR(36) NULL,
      origin_device_number INT NULL,
      actor_id CHAR(36) NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (id),
      UNIQUE KEY sync_events_store_seq_unique (store_id, seq),
      KEY sync_events_created (created_at),
      CONSTRAINT sync_events_store_fkey FOREIGN KEY (store_id) REFERENCES stores (id) ON DELETE CASCADE
    ) ENGINE=InnoDB ${tableCharset}
  `)
}

export async function down(queryInterface) {
  const sequelize = queryInterface.sequelize
  if (await hasTable(sequelize, "sync_events")) await sequelize.query("DROP TABLE sync_events")
}
