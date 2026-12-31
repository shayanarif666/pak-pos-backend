import test from "node:test"
import assert from "node:assert/strict"
import { AppError } from "../errors/AppError.js"
import { GENERIC_MESSAGE, errorText, failedRow } from "./errorText.util.js"

const dbError = (errno, sqlMessage) => Object.assign(new Error(sqlMessage), { name: "SequelizeDatabaseError", original: { errno, sqlMessage } })

test("our own messages are kept", () => {
  assert.equal(errorText(new AppError("Barcode is required", 400)).message, "Barcode is required")
  assert.equal(errorText(new Error("quantity must be > 0")).message, "quantity must be > 0")
  assert.deepEqual(failedRow(new AppError("Product 9 not found", 404)), { message: "Product 9 not found", status: 404 })
})

test("database text becomes plain words", () => {
  assert.deepEqual(errorText(dbError(1264, "Out of range value for column 'selling_price' at row 1")), { message: "Selling price is too large", dataError: true })
  assert.equal(errorText(dbError(1406, "Data too long for column 'slug' at row 1")).message, "Name is too long")
  assert.equal(errorText(dbError(1054, "Unknown column 'x' in 'field list'")).message, GENERIC_MESSAGE)
})

test("an error of the code itself is not shown", () => {
  let error
  try {
    null.id
  } catch (err) {
    error = err
  }
  assert.deepEqual(errorText(error), { message: GENERIC_MESSAGE, dataError: false })
})
