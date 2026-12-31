import test from "node:test"
import assert from "node:assert/strict"
import { deviceUidOf, localIdScope } from "./trace.util.js"

test("device_uid is text; the item's own wins over the one next to items[]", () => {
  assert.equal(deviceUidOf({ device_uid: 12345678901234 }), "12345678901234")
  assert.equal(deviceUidOf({ device_uid: "" }, { device_uid: " 99 " }), "99")
  assert.equal(deviceUidOf({ deviceUid: "7" }, { device_uid: "8" }), "7")
  assert.equal(deviceUidOf(undefined, {}, { device_uid: null }, { device_uid: {} }), null)
})

test("only an old till number needs the time of the sale", () => {
  assert.equal(localIdScope("ORD-20261231-000001", "2026-12-31T10:00:00Z"), "2026-12-31T10:00:00.000Z")
  assert.equal(localIdScope("ORD-20261231-000001", null), "")
  assert.equal(localIdScope("1-1-261231-171231-8BFAE7", "2026-12-31T10:00:00Z"), "")
  assert.equal(localIdScope(null, "2026-12-31T10:00:00Z"), "")
})
