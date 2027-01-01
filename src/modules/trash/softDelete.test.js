import test from "node:test"
import assert from "node:assert/strict"
import { captureReply } from "../../shared/utils/captureReply.util.js"
import { deletedAtOf } from "./softDelete.js"

test("deleted_at: the till's time is kept, nothing sent is now", () => {
  assert.equal(deletedAtOf({ deleted_at: "2026-12-31T10:15:00.000Z" }).toISOString(), "2026-12-31T10:15:00.000Z")
  for (const body of [undefined, {}, { deleted_at: null }, { deleted_at: "" }]) assert.equal(deletedAtOf(body), null)
})

test("deleted_at: a till clock that runs ahead does not delete in the future", () => {
  assert.equal(deletedAtOf({ deleted_at: new Date(Date.now() + 3600000).toISOString() }), null)
})

test("deleted_at: not a date is refused", () => {
  assert.throws(() => deletedAtOf({ deleted_at: "kal" }), { statusCode: 400 })
})

test("captureReply gives the reply back, and passes the error on", async () => {
  assert.deepEqual(await captureReply((req, res) => res.status(201).json({ id: req.id }), { id: 7 }), { status: 201, payload: { id: 7 } })
  await assert.rejects(captureReply((req, res, next) => next(new Error("no")), {}), /no/)
  await assert.rejects(captureReply(async () => { throw new Error("thrown") }, {}), /thrown/)
})
