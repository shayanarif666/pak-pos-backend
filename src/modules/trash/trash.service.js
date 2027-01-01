import { Op } from "sequelize"
import { retryOnDeadlock, wholeTransaction } from "../../db/sequelize.js"
import { AppError } from "../../shared/errors/AppError.js"
import { ConflictError } from "../../shared/errors/ConflictError.js"
import { NotFoundError } from "../../shared/errors/NotFoundError.js"
import { writeAudit } from "../../shared/utils/audit.util.js"
import { likeText } from "../../shared/utils/like.util.js"
import { User } from "../auth/user.model.js"
import { loadLocation } from "../catalog/productStock.service.js"
import { Location } from "../locations/location.model.js"
import { dateBound } from "../orders/reports.service.js"
import { Store } from "../stores/store.model.js"
import { dataOf, DeletedItem } from "./deletedItem.model.js"
import { RESTORE_RULES } from "./restoreRules.js"
import { ADMIN_ONLY_TYPES, TRASH_TYPES } from "./trashTypes.js"

const DEFAULT_DAYS = 7
const DAY = 86400000
const isNumber = (value) => /^\d+$/.test(String(value))

/** A location's own records, and the store-wide ones (products, suppliers…) somebody of that location deleted. */
const atLocation = (id) => ({ [Op.or]: [{ location_id: id }, { location_id: null, by_location_id: id }] })

/** What this person may see: the store admin everything, a manager their own location. */
function visibleTo(actor) {
  if (actor.role === "store_admin") return [{ store_id: actor.store_id }]
  return [{ store_id: actor.store_id, type: { [Op.notIn]: ADMIN_ONLY_TYPES } }, atLocation(actor.location_id || "none")]
}

/** Who may delete it may restore it: a manager does not touch other managers. */
function mayRestore(actor, item) {
  if (actor.role === "store_admin") return true
  return !TRASH_TYPES[item.type]?.adminOnly && !(item.type === "staff" && dataOf(item).role === "manager")
}

async function views(actor, items) {
  const ids = (key) => [...new Set(items.map((item) => item[key]).filter(Boolean))]
  const [people, places] = await Promise.all([
    User.findAll({ where: { id: { [Op.in]: ids("deleted_by") } }, attributes: ["id", "user_number", "name", "role"] }),
    Location.findAll({ where: { id: { [Op.in]: ids("location_id") } }, attributes: ["id", "location_id_int", "name"] }),
  ])
  const person = new Map(people.map((row) => [row.id, { id: row.user_number, name: row.name, role: row.role }]))
  const place = new Map(places.map((row) => [row.id, { id: row.location_id_int, name: row.name }]))
  return items.map((item) => ({
    id: item.id,
    type: item.type,
    type_label: TRASH_TYPES[item.type]?.label || item.type,
    number: item.record_number,
    title: item.title,
    detail: item.detail,
    // null = it belongs to the whole store.
    location: place.get(item.location_id) || null,
    deleted_by: person.get(item.deleted_by) || null,
    channel: item.channel,
    device_uid: item.device_uid,
    deleted_at: item.deleted_at,
    can_restore: mayRestore(actor, item),
  }))
}

const days = (query) => {
  const from = dateBound(query.from)
  const to = dateBound(query.to, true)
  if ((query.from && !from) || (query.to && !to)) throw new AppError("from and to must be dates: 2027-01-31", 400)
  if (from || to) return { ...(from ? { [Op.gte]: from } : {}), ...(to ? { [Op.lte]: to } : {}) }
  // Nothing sent: the last 7 days, today included.
  const today = new Date(Date.now() + 5 * 3600000).toISOString().slice(0, 10)
  return { [Op.gte]: new Date(dateBound(today).getTime() - (DEFAULT_DAYS - 1) * DAY) }
}

/** GET /deleted-items: what can be restored, newest first. */
export async function listDeleted(actor, query, { limit, offset }) {
  const and = [...visibleTo(actor), { open_key: { [Op.ne]: null }, deleted_at: days(query) }]
  const types = String(query.type || "").split(",").map((text) => text.trim()).filter(Boolean)
  const unknown = types.find((type) => !TRASH_TYPES[type])
  if (unknown) throw new AppError(`type must be ${Object.keys(TRASH_TYPES).join(", ")}`, 400)
  if (types.length) and.push({ type: { [Op.in]: types } })
  const places = String(query.location_id || "").split(",").map((text) => text.trim()).filter(Boolean)
  if (places.length && actor.role === "store_admin") {
    const ids = await Promise.all(places.map(async (ref) => (await loadLocation(actor.store_id, ref)).id))
    and.push({ [Op.or]: ids.map(atLocation) })
  }
  if (query.deleted_by) {
    // A staff member's number or UUID, or "admin" = the store admin.
    const ref = String(query.deleted_by)
    const who = ref === "admin" ? { role: "store_admin" } : isNumber(ref) ? { user_number: Number(ref) } : { id: ref }
    const staff = await User.findAll({ where: { store_id: actor.store_id, ...who }, attributes: ["id"] })
    and.push({ deleted_by: { [Op.in]: staff.map((row) => row.id) } })
  }
  const text = String(query.q || "").trim()
  if (text) {
    const like = { [Op.like]: `%${likeText(text)}%` }
    and.push({ [Op.or]: [{ title: like }, { detail: like }, ...(isNumber(text) ? [{ record_number: Number(text) }] : [])] })
  }
  const { rows, count } = await DeletedItem.findAndCountAll({ where: { [Op.and]: and }, order: [["deleted_at", "DESC"], ["created_at", "DESC"], ["id", "ASC"]], limit, offset })
  return { rows: await views(actor, rows), count }
}

/** Loads the line and its record (locked) and works out what a restore would do. */
async function planOf(actor, id, options, transaction) {
  const lock = transaction.LOCK.UPDATE
  const item = await DeletedItem.findOne({ where: { [Op.and]: [...visibleTo(actor), { id }] }, transaction, lock })
  if (!item) throw new NotFoundError("This deleted item was not found")
  if (!item.open_key) throw new ConflictError(`${item.title} is already restored`)
  const { model } = TRASH_TYPES[item.type]
  const row = await model.findOne({ where: { id: item.record_id, store_id: actor.store_id }, paranoid: false, transaction, lock })
  const ctx = { actor, transaction, options, store: await Store.findByPk(actor.store_id, { transaction }) }
  const saved = dataOf(item)
  const plan = !mayRestore(actor, item)
    ? { blocked: "Only the store admin can restore this" }
    : !row
      ? { blocked: "Its data is not in the store any more, so it cannot be restored" }
      : // Brought back some other way: only the line is closed.
        row.deleted_at ? await RESTORE_RULES[item.type].plan(row, saved, ctx) : { done: true, effect: "It is already back in the store." }
  return { item, row, saved, ctx, plan }
}

/** GET /deleted-items/:id: the line, and what a restore would do (effect) or why it cannot (blocked). Saves nothing. */
export async function previewRestore(actor, id) {
  return wholeTransaction(async (transaction) => {
    const { item, plan } = await planOf(actor, id, {}, transaction)
    const [view] = await views(actor, [item])
    return { ...view, blocked: plan.blocked || null, effect: plan.effect || null, ask: plan.ask || null }
  })
}

/** Restores one item: all of it is saved, or nothing. */
export async function restoreItem(actor, { id, ...options }, { channel } = {}) {
  if (!id) throw new AppError("Each item needs the id to restore", 400)
  return retryOnDeadlock(() =>
    wholeTransaction(async (transaction) => {
      const { item, row, saved, ctx, plan } = await planOf(actor, String(id), options, transaction)
      if (plan.blocked) throw new ConflictError(plan.blocked)
      if (!plan.done) await RESTORE_RULES[item.type].apply(row, saved, ctx, plan)
      await item.update({ restored_at: new Date(), restored_by: actor.id, open_key: null }, { transaction })
      const spec = TRASH_TYPES[item.type]
      await writeAudit(
        {
          action: "restore",
          entity_type: String(spec.model.getTableName()),
          entity_id: row.id,
          store_id: actor.store_id,
          store_id_int: ctx.store.store_id_int,
          location_id: item.location_id || item.by_location_id,
          user_id: actor.id,
          channel,
          note: `${spec.label} ${item.title}${item.record_number != null ? ` (#${item.record_number})` : ""} restored`.slice(0, 500),
        },
        { transaction }
      )
      const [view] = await views(actor, [item])
      return { ...view, restored_at: item.restored_at }
    })
  )
}
