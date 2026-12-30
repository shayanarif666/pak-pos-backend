/*
 * Udhaar payments (wasooli): the money a customer pays back. A payment is a credit entry of the
 * customer's ledger, never a sale. A cash one also makes the pay in of the drawer it went into, in
 * the same transaction, so the ledger and the batch's expected cash always agree.
 */
import { sequelize } from "../../db/sequelize.js"
import { Customer } from "./customer.model.js"
import { CustomerCreditEntry } from "./customerCreditEntry.model.js"
import { recordLedgerEntry } from "./customer.service.js"
import { CashMovement } from "../pos/cashMovement.model.js"
import { insertCashMovement, removeCashMovement, resolveTill } from "../pos/cashMovement.service.js"
import { Refs } from "../pos/posResponses.js"
import { nextCustomerPaymentNumber } from "../../shared/utils/counter.util.js"
import { writeAudit } from "../../shared/utils/audit.util.js"
import { moneyText } from "../stores/currency.service.js"
import { NotFoundError } from "../../shared/errors/NotFoundError.js"

const isNumber = (ref) => /^[0-9]+$/.test(String(ref))
const BRANCH_ROLES = new Set(["manager", "cashier"])
const owed = (balance) => Math.max(0, Number(balance || 0))
const extra = (balance) => Math.max(0, -Number(balance || 0))

// ---------------------------------------------------------------- reading

/** Payments (ledger rows) as the replies and lists show them. */
export async function publicPayments(rows) {
  const refs = await new Refs().loadAll({
    customer: rows.map((row) => row.customer_id),
    user: rows.flatMap((row) => [row.created_by, row.cancelled_by]),
    location: rows.map((row) => row.location_id),
    batch: rows.map((row) => row.batch_id),
    device: rows.map((row) => row.device_id),
  })
  return rows.map((row) => {
    const customer = refs.get("customer", row.customer_id)
    const batch = refs.get("batch", row.batch_id)
    return {
      id: row.payment_number,
      // remaining_debt / advance of the customer: now. Those of the payment: right after it.
      customer: customer
        ? { id: customer.customer_number, name: customer.name, phone: customer.phone || null, remaining_debt: Number(customer.remaining_debt), advance: Number(customer.advance) }
        : null,
      amount: Number(row.amount),
      method: row.method,
      remaining_before: owed(row.balance_before),
      remaining_debt: owed(row.balance_after),
      advance: extra(row.balance_after),
      batch_id: batch?.session_number ?? null,
      location: refs.location(row.location_id),
      staff: refs.staff(row.created_by),
      device_id: refs.number("device", row.device_id),
      note: row.note,
      paid_at: row.paid_at,
      status: row.cancelled_at ? "cancelled" : "paid",
      cancelled_at: row.cancelled_at,
      cancelled_by: refs.staff(row.cancelled_by),
      created_at: row.created_at,
    }
  })
}

/** A payment by its number or UUID; a manager / cashier only finds their own location's. */
export async function findPayment(actor, ref) {
  const row = await CustomerCreditEntry.findOne({
    where: {
      store_id: actor.store_id,
      kind: "payment",
      ...(isNumber(ref) ? { payment_number: Number(ref) } : { id: String(ref) }),
      ...(BRANCH_ROLES.has(actor.role) && actor.location_id ? { location_id: actor.location_id } : {}),
    },
  })
  if (!row) throw new NotFoundError("Payment not found")
  return row
}

export async function paymentView(actor, ref) {
  return (await publicPayments([await findPayment(actor, ref)]))[0]
}

// ---------------------------------------------------------------- writing

function audit(actor, row, action, note) {
  return writeAudit({
    action,
    entity_type: "customer_payments",
    entity_id: row.id,
    store_id: row.store_id,
    location_id: row.location_id,
    user_id: actor.id,
    channel: "web",
    note,
  })
}

/** Deleted customers too: the money was already taken at the till, maybe offline. */
async function payingCustomer(storeId, ref, transaction) {
  const row = await Customer.findOne({
    where: { store_id: storeId, ...(isNumber(ref) ? { customer_number: Number(ref) } : { id: ref }) },
    transaction,
  })
  if (!row) throw new NotFoundError(`Customer ${ref} not found`)
  return row
}

/**
 * Saves one payment (parseCustomerPayment). The money is already in the shop, so a closed batch or
 * more than what is owed does not refuse it: the closed batch's figures follow, the extra is advance.
 */
export async function createPayment(store, actor, input) {
  const row = await sequelize.transaction(async (transaction) => {
    const customer = await payingCustomer(store.id, input.customer_id, transaction)
    const till = await resolveTill(store, actor, { ...input, occurred_at: input.paid_at }, transaction)
    const { entry } = await recordLedgerEntry(
      customer,
      {
        kind: "payment",
        entry_type: "credit",
        amount: input.amount,
        method: input.method,
        note: input.note,
        created_by: till.staffId,
        location_id: till.location.id,
        device_id: till.device?.id || null,
        batch_id: till.batch?.id || null,
        paid_at: till.occurredAt,
      },
      { transaction }
    )
    const patch = { payment_number: await nextCustomerPaymentNumber(store.id, transaction) }
    if (input.method === "cash") {
      const movement = await insertCashMovement(
        store,
        till,
        {
          type: "pay_in",
          amount: input.amount,
          reason: `Udhaar payment #${patch.payment_number}`,
          party_type: "customer",
          party_id: customer.id,
          party_name: customer.name.slice(0, 255),
        },
        transaction
      )
      patch.cash_movement_id = movement.id
    }
    return entry.update(patch, { transaction })
  })
  await audit(actor, row, "create", `udhaar payment #${row.payment_number} ${(await moneyText(row.store_id))(row.amount)} (${row.method}) added`)
  // Read back as saved, so the same payment sent again gives the very same reply.
  return paymentView({ store_id: store.id }, row.id)
}

/**
 * Cancels a payment: the customer owes it again and a cash one comes off its batch. The payment stays
 * in the history, marked cancelled. Cancelling it again changes nothing.
 */
export async function cancelPayment(actor, ref, reason = null) {
  const found = await findPayment(actor, ref)
  const done = await sequelize.transaction(async (transaction) => {
    // The customer first, as every ledger write does.
    const customer = await Customer.findByPk(found.customer_id, { transaction, lock: transaction.LOCK.UPDATE })
    const row = await CustomerCreditEntry.findByPk(found.id, { transaction, lock: transaction.LOCK.UPDATE })
    if (row.cancelled_at) return false
    await recordLedgerEntry(
      customer,
      {
        kind: "payment_cancel",
        entry_type: "debit",
        amount: Number(row.amount),
        method: row.method,
        location_id: row.location_id,
        batch_id: row.batch_id,
        created_by: actor.id,
        note: `Payment #${row.payment_number} cancelled${reason ? `: ${reason}` : ""}`,
      },
      { transaction }
    )
    if (row.cash_movement_id) {
      const movement = await CashMovement.findByPk(row.cash_movement_id, { transaction, lock: transaction.LOCK.UPDATE })
      if (movement && !movement.deleted_at) await removeCashMovement(movement, transaction)
    }
    await row.update({ cancelled_at: new Date(), cancelled_by: actor.id }, { transaction })
    return true
  })
  if (done) await audit(actor, found, "delete", `udhaar payment #${found.payment_number} ${(await moneyText(found.store_id))(found.amount)} cancelled`)
  return paymentView(actor, found.id)
}
