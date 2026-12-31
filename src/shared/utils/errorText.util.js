import { logger } from "../../config/logger.js"

export const GENERIC_MESSAGE = "Something went wrong while saving. Check the values and try again"

/** "selling_price" → "selling price"; a slug is made from the name, so the user is told about the name. */
const fieldName = (column) => {
  const name = String(column || "").split(".").pop().replace(/_id$/, "").replace(/_/g, " ").trim()
  return name === "slug" ? "name" : name
}

const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1)
const columnOf = (sql) => capital(fieldName(/column '([^']+)'/i.exec(sql)?.[1]))

/** MySQL's own errors that come from the values sent: errno → what the user reads. */
const DATA_ERRORS = {
  1264: (column) => `${column || "A number"} is too large`,
  1406: (column) => `${column || "A text"} is too long`,
  1366: (column) => `${column || "A field"} has a value that cannot be saved`,
  1292: (column) => `${column || "A date"} is not valid`,
  1265: (column) => `${column || "A field"} has a value that is not allowed`,
  1048: (column) => `${column || "A field"} is required`,
  1062: () => "This is already in use",
  1451: () => "This is used by other records, so it cannot be deleted",
  1452: () => "Something this record points to does not exist any more",
}

const isTechnical = (err) =>
  /^Sequelize|^Aggregate/.test(err?.name || "") || err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError || err instanceof SyntaxError || Boolean(err?.code || err?.sql)

/**
 * What the user may read of an error: { message, dataError }. A message written by us is kept as it is;
 * one of the database or of the code itself ("Out of range value for column …", "Cannot read properties
 * of null") becomes plain words. dataError: the values sent are the reason (a 400, not a 500).
 */
export function errorText(err) {
  if (err?.type === "entity.parse.failed") return { message: "The request body is not valid JSON", dataError: true }
  if (err?.isOperational || err?.statusCode || err?.status || !isTechnical(err)) return { message: err?.message || "Failed", dataError: false }
  const db = err.original || err.parent
  if (DATA_ERRORS[db?.errno]) return { message: DATA_ERRORS[db.errno](columnOf(db.sqlMessage || db.message || "")), dataError: true }
  if (err.name === "SequelizeValidationError" && err.errors?.length) {
    const { path, type } = err.errors[0]
    return { message: `${capital(fieldName(path)) || "A field"} ${type === "notNull Violation" ? "is required" : "is not valid"}`, dataError: true }
  }
  if (err.name === "SequelizeUniqueConstraintError") return { message: "This is already in use", dataError: true }
  return { message: GENERIC_MESSAGE, dataError: false }
}

/** A failed row of a bulk request: { message, status }. The real text of a technical error goes to the log. */
export function failedRow(err) {
  const { message } = errorText(err)
  if (message !== err?.message) logger.error(err?.message || "Failed", { stack: err?.stack })
  return { message, status: err?.statusCode || err?.status || 400 }
}
