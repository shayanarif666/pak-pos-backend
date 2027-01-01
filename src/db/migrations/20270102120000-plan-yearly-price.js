export const name = "20270102120000-plan-yearly-price"

async function hasColumn(sequelize, column) {
  const [rows] = await sequelize.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'plans' AND COLUMN_NAME = ?",
    { replacements: [column] }
  )
  return rows.length > 0
}

/*
 * One plan holds both prices: plans.price_pkr (a month) and plans.yearly_price_pkr (a year); plans.type is gone.
 * The plans there already: a monthly one gets 10 months' price for the year (the "2 months free" offer of the
 * website); a yearly one keeps its price as the yearly one, and its month is a tenth of it.
 */
export async function up(queryInterface) {
  const sequelize = queryInterface.sequelize
  if (!(await hasColumn(sequelize, "yearly_price_pkr"))) {
    await sequelize.query("ALTER TABLE plans ADD COLUMN yearly_price_pkr DECIMAL(12,2) NULL AFTER price_pkr")
  }
  if (await hasColumn(sequelize, "type")) {
    await sequelize.query(
      "UPDATE plans SET yearly_price_pkr = price_pkr, price_pkr = ROUND(price_pkr / 10, 2) WHERE type = 'yearly' AND yearly_price_pkr IS NULL"
    )
  }
  await sequelize.query("UPDATE plans SET yearly_price_pkr = price_pkr * 10 WHERE yearly_price_pkr IS NULL")
  await sequelize.query("ALTER TABLE plans MODIFY COLUMN yearly_price_pkr DECIMAL(12,2) NOT NULL")
  if (await hasColumn(sequelize, "type")) await sequelize.query("ALTER TABLE plans DROP COLUMN type")
}

export async function down(queryInterface) {
  const sequelize = queryInterface.sequelize
  if (!(await hasColumn(sequelize, "type"))) {
    await sequelize.query("ALTER TABLE plans ADD COLUMN type ENUM('monthly','yearly') NOT NULL DEFAULT 'monthly' AFTER code")
  }
  if (await hasColumn(sequelize, "yearly_price_pkr")) await sequelize.query("ALTER TABLE plans DROP COLUMN yearly_price_pkr")
}
