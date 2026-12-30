import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { redactAuditPayload } from "../../shared/utils/audit.util.js"
import { auditedTables, groupMany } from "./auditHooks.js"

const audits = (method, path, table) => auditedTables(method, `/api/v1${path}`).has(table)

describe("which requests the audit hooks write for", () => {
  it("reads never", () => assert.equal(audits("GET", "/products", "products"), false))
  it("a route without a rule: its records", () => {
    assert.equal(audits("PATCH", "/products/bulk/price?x=1", "products"), true)
    assert.equal(audits("DELETE", "/staff/4", "users"), true)
  })
  it("requests with their own entry are left out", () => {
    for (const path of ["/orders/bulk", "/orders/refunds/bulk", "/auth/login", "/batches/open", "/customers/payments/bulk"]) {
      assert.equal(auditedTables("POST", `/api/v1${path}`).size, 0, path)
    }
  })
  it("one entry kind for stock movements and transfers", () => {
    assert.deepEqual([...auditedTables("POST", "/api/v1/stock-movements/bulk")], ["stock_movements"])
    assert.deepEqual([...auditedTables("PATCH", "/api/v1/stock-transfers/bulk/status")], ["stock_transfers"])
  })
})

describe("groupMany", () => {
  const rows = (count) =>
    Array.from({ length: count }, (_, i) => ({ spec: { one: "category" }, store_id: "s", entity_type: "categories", action: "create", title: `category C${i}`, entity_id: `${i}` }))
  it("keeps a few apart", () => assert.equal(groupMany(rows(20)).length, 20))
  it("lists many in one entry", () => {
    const [entry, ...rest] = groupMany(rows(21))
    assert.equal(rest.length, 0)
    assert.equal(entry.note, "21 categories added")
    assert.equal(entry.after_data.records.length, 21)
  })
})

describe("redacting", () => {
  it("hides a PIN but not words that contain it", () => {
    assert.deepEqual(redactAuditPayload({ manager_pin: "1", shipping_fee: 5 }), { manager_pin: "[redacted]", shipping_fee: 5 })
  })
})
