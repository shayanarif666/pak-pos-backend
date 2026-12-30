export const name = "20261230130000-audit-login-failed"

/* audit_logs.action: + login_failed (a wrong password or PIN). */
const ACTIONS = [
  "create", "update", "delete", "login", "logout", "clock_in", "clock_out", "sale", "void", "cancel", "refund",
  "pin_override", "approve", "reject", "license_activate", "backup", "restore",
]
const listed = (actions) => actions.map((action) => `'${action}'`).join(",")

export async function up(queryInterface) {
  const [[column]] = await queryInterface.sequelize.query(
    "SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'audit_logs' AND COLUMN_NAME = 'action'"
  )
  if (!column || column.type.includes("'login_failed'")) return
  await queryInterface.sequelize.query(`ALTER TABLE audit_logs MODIFY action ENUM(${listed([...ACTIONS, "login_failed"])}) NOT NULL`)
}

export async function down(queryInterface) {
  await queryInterface.sequelize.query("DELETE FROM audit_logs WHERE action = 'login_failed'")
  await queryInterface.sequelize.query(`ALTER TABLE audit_logs MODIFY action ENUM(${listed(ACTIONS)}) NOT NULL`)
}
