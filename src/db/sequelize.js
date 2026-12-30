import cls from "cls-hooked"
import { Sequelize } from "sequelize"
import { databaseConfig } from "../config/database.js"

// Queries inside sequelize.transaction(cb) reuse that transaction automatically.
// Without this, helpers that forget `{ transaction }` take a second pool
// connection and concurrent checkouts deadlock the pool.
const namespace = cls.createNamespace("sequelize-tx")
Sequelize.useCLS(namespace)

export const sequelize = new Sequelize(databaseConfig)

const WHOLE = Symbol("wholeTransaction")
const startTransaction = sequelize.transaction.bind(sequelize)

/** The transaction of the wholeTransaction() around this code, if any. */
function enclosing() {
  let current = namespace.get("transaction")
  while (current?.finished && current.parent) current = current.parent
  if (!current || current.finished) return null
  let root = current
  while (root.parent) root = root.parent
  return root[WHOLE] ? current : null
}

// Inside wholeTransaction() a transaction the code opens is a savepoint of it, not a second one.
// Everywhere else sequelize.transaction works as always.
sequelize.transaction = (options, callback) => {
  const fn = typeof options === "function" ? options : callback
  const given = typeof options === "function" ? undefined : options
  const parent = given?.transaction ? null : enclosing()
  return startTransaction(parent ? { ...given, transaction: parent } : given, fn)
}

/** Runs fn so that all it writes is saved together or not at all, whatever transactions it opens itself. */
export function wholeTransaction(fn) {
  return startTransaction((transaction) => {
    transaction[WHOLE] = true
    return fn(transaction)
  })
}

const DEADLOCK_TRIES = 5
const isDeadlock = (err) => (err?.original || err?.parent || err)?.code === "ER_LOCK_DEADLOCK"

/**
 * Runs fn, and again when MySQL gave up its transaction because another request held the same rows (two
 * people moving the same product at once): nothing of it was saved. fn must read what it needs itself and
 * save in one transaction. Inside an open transaction it runs once: that whole transaction is gone.
 */
export async function retryOnDeadlock(fn) {
  const outer = namespace.get("transaction")
  if (outer && !outer.finished) return fn()
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn()
    } catch (err) {
      if (attempt >= DEADLOCK_TRIES || !isDeadlock(err)) throw err
      // A short, uneven wait: the same two requests do not meet again.
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt + Math.random() * 60))
    }
  }
}
