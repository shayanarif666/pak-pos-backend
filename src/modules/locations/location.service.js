import { Op, UniqueConstraintError } from "sequelize"
import { Location } from "./location.model.js"
import { User } from "../auth/user.model.js"
import { ProductStock } from "../catalog/productStock.model.js"
import { StockTransfer } from "../inventory/stockTransfer.model.js"
import { StockTransferItem } from "../inventory/stockTransferItem.model.js"
import { sequelize } from "../../db/sequelize.js"
import {
  ensureSequenceAtLeast,
  nextLocationID,
  nextUserNumber,
} from "../../shared/utils/counter.util.js"
import { setStoreDefaultLocation } from "../stores/store.service.js"
import { assertPlan } from "../../shared/utils/plan.util.js"
import { hashPassword } from "../../shared/utils/hash.util.js"
import { NotFoundError } from "../../shared/errors/NotFoundError.js"
import { AppError } from "../../shared/errors/AppError.js"
import { ForbiddenError } from "../../shared/errors/ForbiddenError.js"
import { ConflictError } from "../../shared/errors/ConflictError.js"
import { assertPinAvailable, PIN_TAKEN_MESSAGE } from "../auth/pin.util.js"
import { Product } from "../catalog/product.model.js"
import { keepForRestore } from "../trash/trashContext.js"

function publicManager(user, { includePin = false } = {}) {
  if (!user) return null
  const json = user.toJSON ? user.toJSON() : user
  return {
    id: json.id,
    name: json.name,
    email: json.email,
    phone: json.phone || null,
    ...(includePin ? { pin: json.pin || null } : {}),
    is_active: json.is_active !== false,
  }
}

export function publicLocation(location, extras = {}) {
  if (!location) return null
  const json = location.toJSON ? location.toJSON() : location
  const manager =
    extras.manager !== undefined
      ? extras.manager
      : publicManager(json.manager || json.User || null)
  return {
    id: json.id,
    store_id: json.store_id,
    store_number: json.store_id_int,
    location_number: json.location_id_int,
    name: json.name,
    address_line: json.address_line,
    city: json.city,
    country: json.country,
    postal_code: json.postal_code,
    phone: json.phone,
    is_default: json.is_default,
    is_active: json.is_active,
    manager,
    created_at: json.created_at,
    updated_at: json.updated_at,
  }
}

export async function createMainCounter(store, fields, { transaction }) {
  const location = await Location.create(
    {
      store_id: store.id,
      store_id_int: store.store_id_int,
      location_id_int: 1,
      name: fields.name,
      address_line: store.address,
      city: "N/A",
      phone: fields.phone,
      is_default: true,
      is_active: true,
    },
    { transaction }
  )
  await ensureSequenceAtLeast(`location:${store.id}`, 1, transaction)
  return location
}

async function unsetOtherDefaults(storeId, keepId, transaction) {
  await Location.update(
    { is_default: false },
    {
      where: { store_id: storeId, id: { [Op.ne]: keepId } },
      transaction,
    }
  )
}

async function assertManagerCredentialsFree(
  storeId,
  email,
  pin,
  transaction,
  exceptUserId = null,
  locationId = null
) {
  if (email) {
    const where = { store_id: storeId, email }
    if (exceptUserId) where.id = { [Op.ne]: exceptUserId }
    const emailTaken = await User.findOne({ where, transaction })
    if (emailTaken) throw new ConflictError("Manager email already registered in this store")
  }

  // PINs are unique per location (see pin.util.js).
  if (pin) {
    await assertPinAvailable(pin, {
      storeId,
      locationId,
      exceptUserId,
      transaction,
    })
  }
}

async function createLocationManager(store, location, manager, transaction) {
  if (!manager) throw new AppError("manager is required", 400)
  await assertManagerCredentialsFree(
    store.id,
    manager.email,
    manager.pin,
    transaction,
    null,
    location.id
  )

  try {
    return await User.create(
      {
        store_id: store.id,
        store_id_int: store.store_id_int,
        user_number: await nextUserNumber(store.id, transaction),
        location_id: location.id,
        location_id_int: location.location_id_int,
        name: manager.name,
        email: manager.email,
        password: await hashPassword(manager.password),
        pin: manager.pin,
        phone: manager.phone,
        role: "manager",
        is_verified: true,
        is_active: true,
      },
      { transaction }
    )
  } catch (err) {
    if (err instanceof UniqueConstraintError) {
      const fields = err.errors?.map((e) => e.path) || []
      if (fields.includes("pin")) {
        throw new ConflictError(PIN_TAKEN_MESSAGE)
      }
      throw new ConflictError("Manager email already registered in this store")
    }
    throw err
  }
}

async function resolveManagersForLocations(storeId, locations) {
  if (!locations.length) {
    return () => null
  }

  const rows = await User.findAll({
    where: {
      store_id: storeId,
      role: "manager",
      deleted_at: null,
    },
    // Same manager as the dashboard's location list shows (managerOf in dashboardLists.js).
    order: [
      ["is_active", "DESC"],
      ["user_number", "ASC"],
    ],
  })

  const byLocationId = new Map()
  const byLocationInt = new Map()
  for (const user of rows) {
    if (user.location_id != null) {
      const key = String(user.location_id).toLowerCase()
      if (!byLocationId.has(key)) byLocationId.set(key, user)
    }
    if (user.location_id_int != null && user.location_id_int !== "") {
      const key = Number(user.location_id_int)
      if (!Number.isNaN(key) && !byLocationInt.has(key)) {
        byLocationInt.set(key, user)
      }
    }
  }

  return (location) => {
    const idKey = String(location.id).toLowerCase()
    if (byLocationId.has(idKey)) return byLocationId.get(idKey)
    const intKey = Number(location.location_id_int)
    if (!Number.isNaN(intKey) && byLocationInt.has(intKey)) {
      return byLocationInt.get(intKey)
    }
    return null
  }
}

/**
 * A page of the branches, each with its staff (managers and cashiers): the POS list. A store admin sees every
 * branch (and the staff PINs), a manager only their own; a cashier sees the branches without the staff.
 * Returns { rows: [{ location, users }], total }.
 */
export async function listLocationsPage(storeId, actor, { limit, offset }) {
  const where = { store_id: storeId, deleted_at: null }
  if (actor?.role === "manager" || actor?.role === "cashier") {
    if (!actor.location_id) return { rows: [], total: 0 }
    where.id = actor.location_id
  }
  const { rows, count } = await Location.findAndCountAll({ where, order: [["location_id_int", "ASC"]], limit, offset })
  const withStaff = actor?.role === "store_admin" || actor?.role === "manager"
  const staff = withStaff && rows.length
    ? await User.findAll({
        where: { store_id: storeId, location_id: { [Op.in]: rows.map((row) => row.id) }, role: { [Op.in]: ["manager", "cashier"] }, deleted_at: null },
        order: [["role", "ASC"], ["user_number", "ASC"]],
      })
    : []
  return {
    rows: rows.map((location) => ({ location, users: withStaff ? staff.filter((user) => user.location_id === location.id) : null })),
    total: count,
  }
}

export async function listLocations(storeId, actor = null) {
  // A deleted branch is left out (its history still loads it by id).
  const where = { store_id: storeId, deleted_at: null }
  if (actor?.role === "manager") {
    if (!actor.location_id) return []
    where.id = actor.location_id
  }
  const includePin = actor?.role === "store_admin"
  const rows = await Location.findAll({
    where,
    order: [["location_id_int", "ASC"]],
    include: [
      {
        model: User,
        as: "users",
        required: false,
        where: { role: "manager" },
        attributes: [
          "id",
          "name",
          "email",
          "phone",
          ...(includePin ? ["pin"] : []),
          "is_active",
          "location_id",
          "location_id_int",
          "created_at",
        ],
      },
    ],
  })
  const findManager = await resolveManagersForLocations(storeId, rows)
  return rows.map((row) => {
    const included =
      Array.isArray(row.users) && row.users.length
        ? [...row.users].sort((a, b) => Number(b.is_active) - Number(a.is_active))[0]
        : null
    return publicLocation(row, {
      manager: publicManager(included || findManager(row), { includePin }),
    })
  })
}

export async function getLocation(storeId, locationId) {
  const location = await Location.findOne({
    where: { id: locationId, store_id: storeId, deleted_at: null },
  })
  if (!location) throw new NotFoundError("Location not found")
  return location
}

export async function getPublicLocation(storeId, locationId, actor = null) {
  if (actor?.role === "manager" && actor.location_id && locationId !== actor.location_id) {
    throw new ForbiddenError("Managers can only view their own location")
  }
  const location = await getLocation(storeId, locationId)
  const findManager = await resolveManagersForLocations(storeId, [location])
  return publicLocation(location, {
    manager: publicManager(findManager(location), {
      includePin: actor?.role === "store_admin",
    }),
  })
}

export async function resolveLocation(locationId) {
  if (!locationId) throw new AppError("locationId is required", 400)
  const location = await Location.findByPk(locationId)
  if (!location) throw new NotFoundError("Location not found")
  return {
    location_id: location.id,
    location_id_int: location.location_id_int,
    store_id: location.store_id,
    store_id_int: location.store_id_int,
  }
}

export async function createLocation(store, fields) {
  return sequelize.transaction(async (transaction) => {
    // Deleted branches do not count towards the plan.
    const count = await Location.count({
      where: { store_id: store.id, deleted_at: null },
      transaction,
    })
    await assertPlan(store, "max_locations", { count })

    let location_id_int = await nextLocationID(store.id, transaction)
    while (
      await Location.findOne({
        where: { store_id: store.id, location_id_int },
        transaction,
      })
    ) {
      location_id_int = await nextLocationID(store.id, transaction)
    }

    const location = await Location.create(
      {
        store_id: store.id,
        store_id_int: store.store_id_int,
        location_id_int,
        name: fields.name,
        address_line: fields.address_line,
        city: fields.city,
        postal_code: fields.postal_code,
        phone: fields.phone,
        is_active: fields.is_active,
        is_default: fields.is_default,
      },
      { transaction }
    )

    if (location.is_default) {
      await unsetOtherDefaults(store.id, location.id, transaction)
      await setStoreDefaultLocation(store.id, location, { transaction })
    }

    // The manager is optional here; the store admin can add one later with POST /staff.
    if (!fields.manager) return publicLocation(location, { manager: null })
    const manager = await createLocationManager(
      store,
      location,
      fields.manager,
      transaction
    )

    return publicLocation(location, {
      manager: {
        ...publicManager(manager, { includePin: true }),
        password: fields.manager.password,
      },
    })
  })
}

export async function updateLocation(storeId, locationId, fields, actor) {
  const location = await Location.findOne({
    // locationId: the location number (e.g. 1) or the UUID.
    where: { ...(/^[0-9]+$/.test(String(locationId)) ? { location_id_int: Number(locationId) } : { id: locationId }), store_id: storeId, deleted_at: null },
  })
  if (!location) throw new NotFoundError("Location not found")
  if (actor?.role === "manager" && location.id !== actor.location_id) {
    throw new ForbiddenError("Managers can only edit their location")
  }

  const { manager: managerFields, ...locationFields } = fields

  if (managerFields && actor?.role !== "store_admin") {
    throw new ForbiddenError("Only the store admin can edit location managers")
  }

  return sequelize.transaction(async (transaction) => {
    if (Object.keys(locationFields).length) {
      await location.update(locationFields, { transaction })
    }
    if (locationFields.is_default === true) {
      await unsetOtherDefaults(storeId, location.id, transaction)
      await setStoreDefaultLocation(storeId, location, { transaction })
      await location.reload({ transaction })
    }

    const findManager = await resolveManagersForLocations(storeId, [location])
    let managerUser = findManager(location)

    if (managerFields) {
      if (managerUser) {
        const patch = {}
        if (managerFields.name !== undefined) patch.name = managerFields.name
        if (managerFields.email !== undefined) {
          await assertManagerCredentialsFree(
            storeId,
            managerFields.email,
            null,
            transaction,
            managerUser.id
          )
          patch.email = managerFields.email
        }
        if (managerFields.phone !== undefined) patch.phone = managerFields.phone
        if (managerFields.is_active !== undefined) patch.is_active = managerFields.is_active
        if (managerFields.password) {
          patch.password = await hashPassword(managerFields.password)
        }
        if (managerFields.pin) {
          await assertManagerCredentialsFree(
            storeId,
            null,
            managerFields.pin,
            transaction,
            managerUser.id,
            location.id
          )
          patch.pin = managerFields.pin
        }
        if (Object.keys(patch).length) {
          await managerUser.update(patch, { transaction })
          await managerUser.reload({ transaction })
        }
      } else {
        if (
          !managerFields.name ||
          !managerFields.email ||
          !managerFields.password ||
          !managerFields.pin
        ) {
          throw new AppError(
            "manager_name, manager_email, manager_password, and manager_pin are required to add a manager",
            400
          )
        }
        managerUser = await createLocationManager(
          { id: storeId, store_id_int: location.store_id_int },
          location,
          managerFields,
          transaction
        )
      }
    }

    return publicLocation(location, {
      manager: publicManager(managerUser, {
        includePin: actor?.role === "store_admin",
      }),
    })
  })
}

/**
 * DELETE /locations/:id — soft delete of a branch (store admin). It leaves the location list, the
 * POS and the plan count; orders, stock movements and staff history still show its name. Not the
 * default location, not while stock is held there or a transfer to / from it is on the way. Its
 * managers and cashiers are switched off (and signed out).
 */
export async function deleteLocation(storeId, locationId) {
  const location = await Location.findOne({ where: { id: locationId, store_id: storeId, deleted_at: null } })
  if (!location) throw new NotFoundError("Location not found")
  if (location.is_default) {
    throw new ConflictError(`${location.name} is the default location: make another location the default first`)
  }
  // Not the stock of a deleted product: nobody can see or move that.
  const stocks = await ProductStock.findAll({
    where: { location_id: location.id, deleted_at: null, qty: { [Op.ne]: 0 } },
    attributes: ["qty"],
    include: [{ model: Product, attributes: [], where: { deleted_at: null } }],
  })
  const held = stocks.reduce((sum, row) => sum + Number(row.qty), 0)
  if (held > 0) {
    throw new ConflictError(`${location.name} still holds ${held} units of stock: transfer it to another location (or set it to 0) first`)
  }
  const openOut = await StockTransfer.count({ where: { store_id: storeId, from_location_id: location.id, status: { [Op.in]: ["pending", "on_the_way"] } } })
  // Lines coming in, on transfers that are not deleted (StockTransfer is paranoid).
  const incoming = await StockTransferItem.findAll({
    where: { store_id: storeId, to_location_id: location.id, status: { [Op.in]: ["pending", "on_the_way"] } },
    attributes: ["transfer_id"],
  })
  const openIn = incoming.length ? await StockTransfer.count({ where: { id: [...new Set(incoming.map((row) => row.transfer_id))] } }) : 0
  if (openOut || openIn) {
    throw new ConflictError(`A stock transfer to or from ${location.name} is still on the way: complete or cancel it first`)
  }
  const now = new Date()
  const team = await User.findAll({
    where: { store_id: storeId, location_id: location.id, role: { [Op.in]: ["manager", "cashier"] }, is_active: true, deleted_at: null },
    attributes: ["id"],
  })
  keepForRestore({ staff: team.map((row) => row.id) })
  await sequelize.transaction(async (transaction) => {
    await location.update({ deleted_at: now, is_active: false }, { transaction })
    // Its staff can no longer work there: switched off, and their tokens stop working.
    await User.update(
      { is_active: false, token_version: sequelize.literal("token_version + 1") },
      { where: { store_id: storeId, location_id: location.id, role: { [Op.in]: ["manager", "cashier"] } }, transaction }
    )
  })
  return { ...publicLocation(location, { manager: null }), deleted_at: now }
}
