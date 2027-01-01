export const name = "20270101120000-deleted-items"

async function hasColumn(sequelize, table, column) {
  const [rows] = await sequelize.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
    { replacements: [table, column] }
  )
  return rows.length > 0
}

/*
 * Recently Deleted.
 *   categories.deleted_at, store_taxes.deleted_at: their delete is a soft delete now, as everywhere else.
 *   deleted_items: one line per delete (what, where, who, when, on which computer, when restored).
 *   open_key is "type:record" while the line is open and NULL once restored: one open line per record.
 */
const COLUMNS = [
  ["categories", "deleted_at", "DATETIME NULL"],
  ["store_taxes", "deleted_at", "DATETIME NULL"],
]

const CREATE = `CREATE TABLE IF NOT EXISTS deleted_items (
  id CHAR(36) NOT NULL,
  store_id CHAR(36) NOT NULL,
  type VARCHAR(32) NOT NULL,
  record_id CHAR(36) NOT NULL,
  record_number INT NULL,
  title VARCHAR(255) NOT NULL,
  detail VARCHAR(500) NULL,
  location_id CHAR(36) NULL,
  by_location_id CHAR(36) NULL,
  deleted_by CHAR(36) NULL,
  device_uid VARCHAR(64) NULL,
  channel VARCHAR(8) NULL,
  deleted_at DATETIME NOT NULL,
  data JSON NULL,
  restored_at DATETIME NULL,
  restored_by CHAR(36) NULL,
  open_key VARCHAR(80) NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY deleted_items_open_key (open_key),
  KEY deleted_items_store_deleted_at (store_id, deleted_at),
  KEY deleted_items_record (record_id)
) ENGINE=InnoDB`

const QTY = (column) => `TRIM(TRAILING '.' FROM TRIM(TRAILING '0' FROM CAST(ABS(${column}) AS CHAR)))`
const WORDS = (column) => `CONCAT(UPPER(LEFT(${column}, 1)), REPLACE(SUBSTRING(${column}, 2), '_', ' '))`

/* What was soft deleted before this table: type, table, number, title, detail, location; joins and a filter where needed. */
const OLD = [
  { type: "variant", table: "products", number: "r.variant_number", title: "CONCAT(COALESCE(p.title, r.title), ' - ', COALESCE(r.variant_name, ''))", joins: "LEFT JOIN products p ON p.id = r.parent_product_id", where: "r.parent_product_id IS NOT NULL" },
  { type: "supplier", table: "suppliers", number: "r.supplier_number", title: "r.name", detail: "r.phone" },
  { type: "customer", table: "customers", number: "r.customer_number", title: "r.name", detail: "r.phone", location: "r.location_id" },
  { type: "staff", table: "users", number: "r.user_number", title: "r.name", detail: WORDS("r.role"), location: "r.location_id", where: "r.store_id IS NOT NULL AND r.role IN ('manager', 'cashier')", data: "JSON_OBJECT('role', r.role)" },
  { type: "location", table: "locations", number: "r.location_id_int", title: "r.name", location: "r.id" },
  { type: "order_discount", table: "order_discounts", number: "r.discount_number", title: "r.name" },
  { type: "bulk_discount", table: "bulk_discounts", number: "r.bulk_number", title: "COALESCE(NULLIF(r.name, ''), CONCAT('Bulk discount #', r.bulk_number))" },
  { type: "bundle_discount", table: "bundle_discounts", number: "r.bundle_number", title: "r.name" },
  { type: "stock_movement", table: "stock_movements", number: "r.movement_number", title: "COALESCE(p.title, 'Product')", detail: `CONCAT(${WORDS("r.movement_type")}, ' ', IF(r.qty < 0, '-', '+'), ${QTY("r.qty")})`, joins: "LEFT JOIN products p ON p.id = r.product_id", location: "r.location_id" },
  { type: "stock_transfer", table: "stock_transfers", number: "r.transfer_number", title: "CONCAT('Transfer #', r.transfer_number)", detail: "CONCAT('From ', l.name)", joins: "LEFT JOIN locations l ON l.id = r.from_location_id", location: "r.from_location_id" },
  // The pay in of a cancelled udhaar payment went with that payment: it is not a delete of its own.
  { type: "cash_movement", table: "cash_movements", number: "r.movement_number", title: "CONCAT(IF(r.type = 'pay_in', 'Pay In ', 'Pay Out '), FORMAT(r.amount, 2))", detail: "LEFT(r.reason, 500)", location: "r.location_id", where: "NOT EXISTS (SELECT 1 FROM customer_credit_entries e WHERE e.cash_movement_id = r.id)" },
  { type: "batch", table: "register_sessions", number: "r.session_number", title: "CONCAT('Batch #', r.session_number)", detail: "CONCAT(u.name, ', ', r.status)", joins: "LEFT JOIN users u ON u.id = r.cashier_id", location: "r.location_id" },
  { type: "staff_session", table: "staff_sessions", number: "r.session_number", title: "COALESCE(u.name, 'Staff session')", detail: "CONCAT('Session #', r.session_number)", joins: "LEFT JOIN users u ON u.id = r.user_id", location: "r.location_id" },
]

export async function up(queryInterface) {
  const sequelize = queryInterface.sequelize
  for (const [table, column, type] of COLUMNS) {
    if (!(await hasColumn(sequelize, table, column))) await sequelize.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  }
  await sequelize.query(CREATE)
  for (const old of OLD) {
    // Who deleted it: only where the audit log has it.
    await sequelize.query(
      `INSERT IGNORE INTO deleted_items
         (id, store_id, type, record_id, record_number, title, detail, location_id, by_location_id, deleted_by, device_uid, channel, deleted_at, data, open_key, created_at)
       SELECT UUID(), r.store_id, '${old.type}', r.id, ${old.number}, LEFT(${old.title}, 255), ${old.detail || "NULL"}, ${old.location || "NULL"},
              IF(w.role = 'store_admin', NULL, w.location_id), w.id, a.device_uid, a.channel, r.deleted_at, ${old.data || "NULL"}, CONCAT('${old.type}:', r.id), NOW()
       FROM ${old.table} r
       ${old.joins || ""}
       LEFT JOIN audit_logs a ON a.id = (
         SELECT x.id FROM audit_logs x WHERE x.entity_id = r.id AND x.entity_type = '${old.table}' AND x.action = 'delete' ORDER BY x.created_at DESC LIMIT 1)
       LEFT JOIN users w ON w.id = a.user_id
       WHERE r.deleted_at IS NOT NULL${old.where ? ` AND ${old.where}` : ""}`
    )
  }
}

export async function down(queryInterface) {
  const sequelize = queryInterface.sequelize
  await sequelize.query("DROP TABLE IF EXISTS deleted_items")
  for (const [table, column] of COLUMNS) {
    if (await hasColumn(sequelize, table, column)) await sequelize.query(`ALTER TABLE ${table} DROP COLUMN ${column}`)
  }
}
