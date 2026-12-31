import { likeText } from "../../shared/utils/like.util.js"
import { Op } from "sequelize"
import { sequelize } from "../../db/sequelize.js"
import { Customer } from "./customer.model.js"
import { CustomerCreditEntry } from "./customerCreditEntry.model.js"
import { Location } from "../locations/location.model.js"
import { Refs } from "../pos/posResponses.js"
import { copyVisibility, publicVisibility } from "../../db/channelVisibility.js"
import { nextCustomerNumber } from "../../shared/utils/counter.util.js"
import { AppError } from "../../shared/errors/AppError.js"
import { ConflictError } from "../../shared/errors/ConflictError.js"
import { NotFoundError } from "../../shared/errors/NotFoundError.js"

function money(value) {
  return Math.round(Number(value || 0) * 100) / 100
}

const locationInclude = {
  model: Location,
  attributes: ["id", "name", "location_id_int"],
}

function publicCustomer(row) {
  const json = row.toJSON ? row.toJSON() : row
  return {
    id: json.id,
    store_id: json.store_id,
    store_number: json.store_id_int,
    customer_number: json.customer_number,
    location_id: json.location_id,
    location_number: json.Location?.location_id_int ?? null,
    user_id: json.user_id,
    name: json.name,
    email: json.email,
    phone: json.phone,
    total_debt: Number(json.total_debt || 0),
    remaining_debt: Number(json.remaining_debt || 0),
    advance: Number(json.advance || 0),
    debt_notes: json.debt_notes || null,
    is_active: json.is_active,
    ...publicVisibility(json),
    created_at: json.created_at,
    updated_at: json.updated_at,
  }
}

async function resolveLocation(storeId, locationId) {
  if (!locationId) return null
  const location = await Location.findOne({
    where: { id: locationId, store_id: storeId },
  })
  if (!location) throw new NotFoundError("Location not found")
  return location.id
}

export async function listCustomers(storeId, query = {}) {
  const where = { store_id: storeId, deleted_at: null }
  if (query.q) {
    const q = `%${likeText(String(query.q).trim())}%`
    where[Op.or] = [
      { name: { [Op.like]: q } },
      { phone: { [Op.like]: q } },
      { email: { [Op.like]: q } },
    ]
  }
  const rows = await Customer.findAll({
    where,
    include: [locationInclude],
    order: [["created_at", "DESC"]],
  })
  return rows.map(publicCustomer)
}

export async function getCustomer(storeId, id) {
  const row = await Customer.findOne({
    // id: the customer number (e.g. 1) or the UUID.
    where: { ...(/^[0-9]+$/.test(String(id)) ? { customer_number: Number(id) } : { id }), store_id: storeId, deleted_at: null },
    include: [locationInclude],
  })
  if (!row) throw new NotFoundError("Customer not found")
  return row
}

/**
 * DELETE /customers/:id — soft delete: hidden from every list and the POS; sales and ledger stay.
 * Refused while they owe udhaar: the debt would leave the reports with them.
 */
export async function deleteCustomer(storeId, id) {
  const row = await getCustomer(storeId, id)
  const owed = Number(row.remaining_debt || 0)
  if (owed > 0) throw new ConflictError(`${row.name} still owes ${owed} udhaar. Receive the payment or clear the debt first, then delete.`)
  const view = publicCustomer(row)
  const deleted_at = new Date()
  await row.update({ deleted_at, is_active: false })
  return { ...view, is_active: false, deleted_at }
}

export async function getCustomerView(storeId, id) {
  return publicCustomer(await getCustomer(storeId, id))
}

export async function createCustomer(store, fields) {
  const location_id = await resolveLocation(store.id, fields.location_id)
  const remaining =
    fields.remaining_debt == null
      ? fields.total_debt == null
        ? 0
        : Number(fields.total_debt)
      : Number(fields.remaining_debt)
  const total = fields.total_debt == null ? remaining : Number(fields.total_debt)
  if (remaining > total) {
    throw new AppError("remaining_debt cannot be greater than total_debt", 400)
  }
  const row = await Customer.create({
    store_id: store.id,
    store_id_int: store.store_id_int,
    customer_number: await nextCustomerNumber(store.id),
    location_id,
    name: fields.name,
    email: fields.email,
    phone: fields.phone,
    total_debt: 0,
    remaining_debt: 0,
    debt_notes: fields.debt_notes || null,
    is_active: true,
    is_pos_visible: fields.is_pos_visible,
    is_web_visible: fields.is_web_visible,
    channel: fields.channel,
  })
  if (total > 0) {
    await sequelize.transaction(async (transaction) => {
      await recordLedgerEntry(
        row,
        {
          entry_type: "debit",
          amount: total,
          note: fields.debt_notes || "Opening total debt",
        },
        { transaction }
      )
      const paid = money(total - remaining)
      if (paid > 0) {
        await recordLedgerEntry(
          row,
          {
            entry_type: "credit",
            amount: paid,
            note: "Opening amount already paid",
          },
          { transaction }
        )
      }
    })
    await row.reload({ include: [locationInclude] })
  } else {
    await row.reload({ include: [locationInclude] })
  }
  return publicCustomer(row)
}

/**
 * Edits a customer. A changed total_debt / remaining_debt is written to the ledger as an adjustment
 * (the figures on the row always come from the ledger), so the next sale or payment keeps it.
 */
export async function updateCustomer(storeId, id, fields, actor = null) {
  const row = await getCustomer(storeId, id)
  const { total_debt, remaining_debt, ...patch } = fields
  if (fields.location_id !== undefined) {
    patch.location_id = await resolveLocation(storeId, fields.location_id)
  }
  await sequelize.transaction(async (transaction) => {
    if (total_debt !== undefined || remaining_debt !== undefined) {
      const locked = await lockCustomer(row, transaction)
      const remaining = remaining_debt !== undefined ? money(remaining_debt) : Number(locked.remaining_debt)
      let total = total_debt !== undefined ? money(total_debt) : Number(locked.total_debt)
      if (remaining > total) {
        if (total_debt !== undefined) throw new AppError("remaining_debt cannot be greater than total_debt", 400)
        total = remaining
      }
      await setLedger(locked, { total, remaining }, { created_by: actor?.id, note: "Changed in Edit Customer" }, transaction)
    }
    await row.update(patch, { transaction })
  })
  await row.reload({ include: [locationInclude] })
  return publicCustomer(row)
}

/** GET /customers/:id/credit — the khata: every entry, newest first, with who / where / how of each. */
export async function listCredit(storeId, customerId) {
  const customer = await getCustomer(storeId, customerId)
  const rows = await CustomerCreditEntry.findAll({
    where: { store_id: storeId, customer_id: customer.id },
    order: [["created_at", "DESC"]],
  })
  const refs = await new Refs().loadAll({
    user: rows.map((row) => row.created_by),
    location: rows.map((row) => row.location_id),
    batch: rows.map((row) => row.batch_id),
    order: rows.map((row) => row.order_id),
  })
  return rows.map((row) => ({
    ...row.toJSON(),
    staff: refs.staff(row.created_by),
    location: refs.location(row.location_id),
    batch_number: refs.number("batch", row.batch_id),
    order_number: refs.number("order", row.order_id),
    order_local_id: refs.get("order", row.order_id)?.client_local_id || null,
  }))
}

// ---------------------------------------------------------------- ledger
// A customer's balance is the sum of their entries. Every write locks the customer first, so two
// tills writing at the same moment take turns.

const lockCustomer = (customer, transaction) => Customer.findByPk(customer.id, { transaction, lock: transaction.LOCK.UPDATE })

/**
 * { total, balance } of the entries. balance: what is owed (below 0 = paid in advance). total: all
 * the udhaar ever taken, which undoing a payment or correcting the paid part does not change.
 */
async function ledgerOf(customer, transaction) {
  // A locking read: the latest saved entries, not the transaction's older snapshot.
  const entries = await CustomerCreditEntry.findAll({
    where: { customer_id: customer.id, store_id: customer.store_id },
    attributes: ["entry_type", "amount", "kind"],
    transaction,
    lock: transaction.LOCK.UPDATE,
  })
  let total = 0
  let balance = 0
  for (const { entry_type, amount, kind } of entries) {
    const signed = entry_type === "debit" ? Number(amount) : -Number(amount)
    balance += signed
    if (kind === "debt_adjustment" || (entry_type === "debit" && !["payment_cancel", "paid_adjustment"].includes(kind))) total += signed
  }
  return { total: money(total), balance: money(balance) }
}

function insertEntry(customer, fields, transaction) {
  return CustomerCreditEntry.create(
    {
      ...fields,
      store_id: customer.store_id,
      customer_id: customer.id,
      order_id: fields.order_id || null,
      due_date: fields.due_date || null,
      note: fields.note || null,
      created_by: fields.created_by || null,
      ...copyVisibility(customer),
    },
    { transaction }
  )
}

/** Writes the ledger's figures on the customer (locked). */
async function syncCustomerDebt(customer, { total, balance }, transaction) {
  await customer.update(
    { total_debt: Math.max(0, total), remaining_debt: Math.max(0, balance), advance: Math.max(0, -balance) },
    { transaction }
  )
}

/** Brings the ledger of a locked customer to these figures with adjustment entries; returns its { total, balance }. */
async function setLedger(customer, { total, remaining }, { created_by = null, note }, transaction) {
  const now = await ledgerOf(customer, transaction)
  // An unchanged remaining of 0 keeps the advance behind it.
  const balance = remaining === Math.max(0, now.balance) ? now.balance : remaining
  const add = (kind, difference) =>
    difference
      ? insertEntry(customer, { kind, entry_type: difference > 0 ? "debit" : "credit", amount: Math.abs(difference), note, created_by }, transaction)
      : null
  const totalChange = money(total - now.total)
  await add("debt_adjustment", totalChange)
  await add("paid_adjustment", money(balance - now.balance - totalChange))
  await syncCustomerDebt(customer, { total, balance }, transaction)
  return { total, balance }
}

/**
 * Adds one entry to a customer's ledger and updates their balance. fields: entry_type, amount and any
 * other column of the entry. The entry keeps the balance before and after it.
 */
export async function recordLedgerEntry(customer, fields, { transaction }) {
  const locked = await lockCustomer(customer, transaction)
  // Figures edited on the row before adjustments existed: the ledger takes them over first.
  const before = await setLedger(
    locked,
    { total: Number(locked.total_debt), remaining: Number(locked.remaining_debt) },
    { note: "Balance set earlier in Edit Customer" },
    transaction
  )
  const debit = fields.entry_type === "debit"
  const amount = money(fields.amount)
  const after = {
    total: debit && fields.kind !== "payment_cancel" ? money(before.total + amount) : before.total,
    balance: money(before.balance + (debit ? amount : -amount)),
  }
  const entry = await insertEntry(locked, { ...fields, amount, balance_before: before.balance, balance_after: after.balance }, transaction)
  await syncCustomerDebt(locked, after, transaction)
  const debt = { total_debt: Number(locked.total_debt), remaining_debt: Number(locked.remaining_debt), advance: Number(locked.advance) }
  // The caller's copy shows the new figures too.
  customer.set(debt, { raw: true })
  return { entry, ...debt }
}

export async function addCreditEntry(storeId, customerId, fields, actor) {
  const customer = await getCustomer(storeId, customerId)
  if (fields.amount <= 0) throw new AppError("amount must be > 0", 400)

  return sequelize.transaction(async (transaction) =>
    recordLedgerEntry(
      customer,
      {
        entry_type: fields.entry_type,
        amount: fields.amount,
        due_date: fields.due_date,
        note: fields.note,
        created_by: actor.id,
      },
      { transaction }
    )
  )
}
