/*
 * The history of the cash drawers (dashboard: Cash Movements): one line for everything that happened
 * to a drawer — batch opening, every sale, refund and void, udhaar paid back, Pay In and Pay Out —
 * with what the drawer held after it.
 *
 * Sales, refunds and voids are read from the orders themselves; nothing is copied into
 * cash_movements, so a sale can never be counted twice. A batch's lines add up to its expected cash.
 * A sale paid by card / wallet / udhaar has its line too, with nothing in or out of the drawer.
 */
import { Op, QueryTypes } from "sequelize"
import { sequelize } from "../../db/sequelize.js"
import { Order } from "../orders/order.model.js"
import { OrderRefund } from "../orders/orderRefund.model.js"
import { Payment } from "../payments/payment.model.js"
import { CustomerCreditEntry } from "../customers/customerCreditEntry.model.js"
import { dateBound } from "../orders/reports.service.js"
import { money } from "../commerce/pricing.service.js"
import { AppError } from "../../shared/errors/AppError.js"
import { CashMovement } from "./cashMovement.model.js"
import { RegisterSession } from "./registerSession.model.js"
import { publicCashMovement } from "./cashMovement.service.js"
import { Refs } from "./posResponses.js"
import { idOf, listOf, locationWhere, paged, pageOf, queryRef, scopeOf, staffOf } from "./posHistory.service.js"

export const CASH_HISTORY_TYPES = ["opening", "sale", "refund", "void", "udhaar", "pay_in", "pay_out"]

const CASH_PAID = "(SELECT COALESCE(SUM(p.amount), 0) FROM payments p WHERE p.order_id = o.id AND p.method = 'cash' AND p.status = 'success')"

/*
 * Every line: kind, ref (its number), row_id, at, batch_id, location_id, staff_id, cash_in, cash_out,
 * drawer (1 = it is part of the batch's expected cash), txt (what the search looks in).
 * {b} narrows a part to some batches (its batch column is put in for %).
 */
const parts = (batches) => {
  const only = (column) => (batches ? ` AND ${column} IN (:batches)` : "")
  // A refund saved before refunds kept their batch came out of its sale's batch.
  const refundBatch = "IF(r.register_session_id IS NULL AND r.discount_amount IS NULL, o.register_session_id, r.register_session_id)"
  return `
    SELECT 'opening' AS kind, 0 AS step, s.session_number AS ref, s.id AS row_id, s.opened_at AS at, s.id AS batch_id, s.location_id, s.cashier_id AS staff_id,
      s.opening_cash AS cash_in, 0 AS cash_out, 1 AS drawer, '' AS txt
    FROM register_sessions s WHERE s.store_id = :store AND s.deleted_at IS NULL${only("s.id")}
    UNION ALL
    SELECT 'sale', 1, o.order_number, o.id, o.placed_at, o.register_session_id, o.location_id, o.cashier_id,
      ${CASH_PAID}, 0, 1, COALESCE(c.name, '')
    FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
    WHERE o.store_id = :store AND o.order_status IN ('completed', 'partial_refunded', 'refunded', 'voided')${only("o.register_session_id")}
    UNION ALL
    SELECT 'refund', 2, r.refund_number, r.id, COALESCE(r.refunded_at, r.created_at), ${refundBatch}, r.location_id, r.cashier_id,
      0, IF(JSON_TYPE(r.payments) = 'ARRAY',
        (SELECT COALESCE(SUM(j.amount), 0) FROM JSON_TABLE(r.payments, '$[*]' COLUMNS (method VARCHAR(32) PATH '$.method', amount DECIMAL(12, 2) PATH '$.amount')) j WHERE j.method = 'cash'),
        r.amount), 1, r.reason
    FROM order_refunds r JOIN orders o ON o.id = r.order_id
    WHERE r.store_id = :store${only(refundBatch)}
    UNION ALL
    SELECT 'void', 3, o.order_number, o.id, COALESCE(a.at, o.updated_at), o.register_session_id, o.location_id, o.voided_by,
      0, ${CASH_PAID},
      -- Voided after its batch was closed: that drawer had been counted with the money in it.
      IF(COALESCE(a.adjusted, IF(s.closed_at IS NULL OR a.at <= s.closed_at, 'true', 'false')) = 'true', 1, 0), COALESCE(o.void_reason, '')
    FROM orders o
      LEFT JOIN register_sessions s ON s.id = o.register_session_id
      LEFT JOIN (SELECT entity_id, MAX(created_at) AS at, MAX(JSON_UNQUOTE(JSON_EXTRACT(after_data, '$.batch_adjusted'))) AS adjusted
        FROM audit_logs WHERE store_id = :store AND action = 'void' GROUP BY entity_id) a ON a.entity_id = o.id
    WHERE o.store_id = :store AND o.order_status = 'voided'${only("o.register_session_id")}
    UNION ALL
    SELECT IF(e.id IS NULL, m.type, 'udhaar'), 4, m.movement_number, m.id, m.occurred_at, m.batch_id, m.location_id, m.staff_id,
      IF(m.type = 'pay_in', m.amount, 0), IF(m.type = 'pay_out', m.amount, 0), 1, CONCAT_WS(' ', m.reason, m.party_name)
    FROM cash_movements m LEFT JOIN customer_credit_entries e ON e.cash_movement_id = m.id AND e.store_id = :store AND e.kind = 'payment'
    WHERE m.store_id = :store AND m.deleted_at IS NULL${only("m.batch_id")}
    UNION ALL
    SELECT 'udhaar', 5, e.payment_number, e.id, COALESCE(e.paid_at, e.created_at), e.batch_id, e.location_id, e.created_by,
      0, 0, 0, COALESCE(c.name, '')
    FROM customer_credit_entries e LEFT JOIN customers c ON c.id = e.customer_id
    WHERE e.store_id = :store AND e.kind = 'payment' AND e.cash_movement_id IS NULL AND e.cancelled_at IS NULL${only("e.batch_id")}`
}

const keyOf = (row) => `${row.step}|${row.row_id}`
const select = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT })

/** What each drawer held after each of its lines: Map(line key → amount), from every line of those batches. */
async function balancesOf(store, batchIds) {
  const held = new Map()
  const typed = new Map()
  if (!batchIds.length) return { held, typed }
  const [lines, sessions] = await Promise.all([
    select(`SELECT * FROM (${parts(true)}) h WHERE h.drawer = 1 ORDER BY h.step > 0, h.at, h.step, h.ref`, { store, batches: batchIds }),
    RegisterSession.findAll({ where: { id: { [Op.in]: batchIds } }, attributes: ["id", "cash_in", "cash_out"], raw: true }),
  ])
  // Cash in / out typed on the batch itself has no line of its own: it is in the drawer from the start.
  for (const session of sessions) typed.set(session.id, money(Number(session.cash_in) - Number(session.cash_out)))
  for (const line of lines) if (line.step === 4) typed.set(line.batch_id, money(typed.get(line.batch_id) - Number(line.cash_in) + Number(line.cash_out)))
  const now = new Map(typed)
  for (const line of lines) {
    const amount = money((now.get(line.batch_id) || 0) + Number(line.cash_in) - Number(line.cash_out))
    now.set(line.batch_id, amount)
    held.set(keyOf(line), amount)
  }
  return { held, typed }
}

const byId = async (model, ids, options = {}) =>
  new Map((ids.length ? await model.findAll({ where: { id: { [Op.in]: ids } }, ...options }) : []).map((row) => [row.id, row]))

const cashRefund = (refund) => (Array.isArray(refund.payments) ? refund.payments : [{ method: "cash", amount: refund.amount }]).map((row) => ({ method: row.method, amount: Number(row.amount || 0) }))

/** The lines of a page with what they are about: the order, the customer, the methods, the pay in / out. */
async function views(store, lines) {
  const ids = (...steps) => lines.filter((line) => steps.includes(line.step)).map((line) => line.row_id)
  const [refunds, movements, entries, { held, typed }] = await Promise.all([
    byId(OrderRefund, ids(2)),
    byId(CashMovement, ids(4)),
    byId(CustomerCreditEntry, ids(5)),
    balancesOf(store, [...new Set(lines.map((line) => line.batch_id).filter(Boolean))]),
  ])
  const orders = await byId(Order, [...new Set([...ids(1, 3), ...[...refunds.values()].map((row) => row.order_id)])], { include: [{ model: Payment }] })
  const moves = [...movements.values()]
  const parties = (type) => moves.filter((row) => row.party_type === type).map((row) => row.party_id)
  const refs = await new Refs().loadAll({
    user: [...lines.map((line) => line.staff_id), ...moves.flatMap((row) => [row.staff_id, row.from_user, row.to_user]), ...parties("staff")],
    location: lines.map((line) => line.location_id),
    batch: lines.map((line) => line.batch_id),
    device: moves.map((row) => row.device_id),
    supplier: parties("supplier"),
    customer: [...parties("customer"), ...[...orders.values()].map((row) => row.customer_id), ...[...entries.values()].map((row) => row.customer_id)],
  })
  const customerOf = (id) => {
    const row = id ? refs.get("customer", id) : null
    return row ? { type: "customer", id: row.customer_number, name: row.name } : null
  }
  return lines.map((line) => {
    const batch = line.batch_id ? refs.get("batch", line.batch_id) : null
    const refund = line.step === 2 ? refunds.get(line.row_id) : null
    const order = orders.get(refund ? refund.order_id : line.row_id) || null
    const movement = movements.has(line.row_id) ? publicCashMovement(movements.get(line.row_id), refs) : null
    const entry = entries.get(line.row_id)
    const paid = order ? (order.Payments || []).filter((row) => row.status === "success").map((row) => ({ method: row.method, amount: Number(row.amount) })) : []
    const view = {
      id: `${line.kind}-${line.step}-${line.ref}`,
      type: line.kind,
      number: line.ref,
      occurred_at: line.at,
      order: order ? { id: order.order_number, status: order.order_status } : null,
      // The whole amount of the sale / refund / payment, whatever it was paid with.
      amount: money(Number(line.cash_in) + Number(line.cash_out)),
      payments: [],
      cash_in: Number(line.cash_in),
      cash_out: Number(line.cash_out),
      // What the drawer held after it; null = it did not touch a batch's drawer.
      drawer: held.get(keyOf(line)) ?? null,
      reason: null,
      party: null,
      batch: batch ? { id: batch.session_number, status: batch.status } : null,
      location: refs.location(line.location_id),
      staff: refs.staff(line.staff_id),
      movement,
    }
    if (line.step === 0) view.typed_on_batch = typed.get(line.batch_id) || 0
    if (order) view.party = customerOf(order.customer_id)
    if (line.step === 1 || line.step === 3) {
      view.amount = Number(order.total_amount)
      view.payments = paid
    }
    if (line.step === 1) {
      // Cash handed over and the change given back (only the net stays in the drawer).
      view.cash_given = Number(line.cash_in) > 0 && Number(order.change_due) > 0 ? money(Number(line.cash_in) + Number(order.change_due)) : null
      view.change_given = view.cash_given == null ? null : Number(order.change_due)
      view.on_credit = money(Math.max(0, Number(order.total_amount) - paid.reduce((total, row) => total + row.amount, 0)))
    }
    if (line.step === 3) view.reason = order.void_reason
    if (refund) Object.assign(view, { amount: Number(refund.amount), payments: cashRefund(refund), reason: refund.reason })
    if (movement) Object.assign(view, { reason: movement.reason, party: movement.party, payments: [{ method: "cash", amount: movement.amount }] })
    if (entry) Object.assign(view, { amount: Number(entry.amount), payments: [{ method: entry.method, amount: Number(entry.amount) }], party: customerOf(entry.customer_id), reason: `Udhaar payment #${entry.payment_number}` })
    return view
  })
}

/**
 * GET /cash-movements/history — newest first. Filters: types (one or several), drawer=true (only
 * lines that moved cash), locations, staffId, batchId, from / to, q (a number, a reason, a name).
 * summary: the cash of every matching line, by what it was.
 */
export async function cashHistory(req) {
  const { query } = req
  const scope = await scopeOf(req)
  const pageInfo = pageOf(query)
  const values = { store: scope.store_id, limit: pageInfo.limit, offset: pageInfo.offset }
  const where = ["1 = 1"]
  const types = listOf(query, "types", "type")
  if (types.length) {
    const bad = types.find((type) => !CASH_HISTORY_TYPES.includes(type))
    if (bad) throw new AppError(`types takes one or several of: ${CASH_HISTORY_TYPES.join(", ")}`, 400)
    where.push("h.kind IN (:types)")
    values.types = types
  }
  if (queryRef(query, "drawer") === "true") where.push("(h.cash_in > 0 OR h.cash_out > 0)")
  const place = (await locationWhere(scope, query)).location_id
  if (place) {
    where.push("h.location_id IN (:places)")
    values.places = [].concat(place[Op.in] || place)
  }
  values.staff = await staffOf(scope, query)
  if (values.staff) where.push("h.staff_id = :staff")
  const batchRef = queryRef(query, "batchId", "batch_id")
  if (batchRef) {
    values.batches = [await idOf(RegisterSession, "session_number", scope.store_id, batchRef, "Batch")]
  }
  // The days are the store's (Pakistan), wherever the server is.
  for (const [key, sign, end] of [["from", ">=", false], ["to", "<=", true]]) {
    const raw = queryRef(query, key)
    if (!raw) continue
    const bound = dateBound(raw, end)
    if (!bound) throw new AppError(`${key} must be a date`, 400)
    // As UTC text: a Date put into a raw query is written in the server's own time zone.
    values[key] = bound.toISOString().slice(0, 23).replace("T", " ")
    where.push(`h.at ${sign} :${key}`)
  }
  const text = queryRef(query, "q")
  if (text) {
    const number = /^#?(\d+)$/.exec(text)
    values.like = `%${text.replace(/[\\%_]/g, "\\$&")}%`
    values.number = number ? Number(number[1]) : -1
    where.push("(h.txt LIKE :like OR h.ref = :number)")
  }
  const from = `FROM (${parts(Boolean(batchRef))}) h WHERE ${where.join(" AND ")}`
  const [lines, sums] = await Promise.all([
    select(`SELECT h.* ${from} ORDER BY h.at DESC, h.step DESC, h.ref DESC LIMIT :limit OFFSET :offset`, values),
    select(`SELECT h.kind, COUNT(*) AS n, SUM(h.cash_in) AS cash_in, SUM(h.cash_out) AS cash_out ${from} GROUP BY h.kind`, values),
  ])
  const of = (kind, key) => Number(sums.find((row) => row.kind === kind)?.[key] || 0)
  const count = sums.reduce((total, row) => total + Number(row.n), 0)
  const summary = {
    count,
    opening: of("opening", "cash_in"),
    sales: of("sale", "cash_in"),
    refunds: money(of("refund", "cash_out") + of("void", "cash_out")),
    udhaar: of("udhaar", "cash_in"),
    pay_in: of("pay_in", "cash_in"),
    pay_out: of("pay_out", "cash_out"),
  }
  summary.net = money(summary.sales + summary.udhaar + summary.pay_in - summary.refunds - summary.pay_out)
  return { ...paged(await views(scope.store_id, lines), count, pageInfo), summary }
}
