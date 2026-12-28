import test from "node:test"
import assert from "node:assert/strict"
import { moveSplit, splitStock, stockInUnits } from "./packSplit.util.js"

const both = { title: "Cola", is_pack_product: true, pack_size: 10, sell_loose: true }
const packOnly = { ...both, sell_loose: false }
const single = { title: "Soap", is_pack_product: false, pack_size: null }

/** Runs moves on { qty, loose } and returns [packs, loose]. */
function run(product, qty, looseQty, ...moves) {
  for (const move of moves) {
    looseQty = moveSplit(product, { qty, looseQty, ...move }).loose_qty
    qty += move.delta
  }
  const { packs, loose } = splitStock(product, qty, looseQty)
  return [packs, loose]
}
const pack = (n) => ({ delta: n * 10 })
const unit = (n) => ({ delta: n, looseDelta: n })

test("splitStock: the saved loose units, else what does not fill a pack", () => {
  assert.deepEqual(splitStock(both, 220, 100), { packs: 12, loose: 100 })
  assert.deepEqual(splitStock(both, 225, null), { packs: 22, loose: 5 })
  assert.deepEqual(splitStock(both, 225, "100.0000"), { packs: 22, loose: 5 })
  assert.deepEqual(splitStock(packOnly, 220, 100), { packs: 22, loose: 0 })
  assert.equal(splitStock(single, 220, 100), null)
})

test("sales: packs and loose units come off their own count", () => {
  assert.deepEqual(run(both, 220, 100, pack(-1)), [11, 100])
  assert.deepEqual(run(both, 220, 100, unit(-3)), [12, 97])
})

test("loose units run out: a pack is opened", () => {
  assert.deepEqual(run(both, 32, 2, unit(-5)), [2, 7])
  assert.deepEqual(run(both, 32, 2, unit(-25)), [0, 7])
})

test("no sealed pack left: a pack comes out of the loose units", () => {
  assert.deepEqual(run(both, 100, 100, pack(-1)), [0, 90])
  assert.equal(moveSplit(both, { qty: 100, looseQty: 100, delta: -10 }).loose_moved, -10)
  assert.deepEqual(run(both, 110, 100, pack(-3)), [0, 80])
})

test("refunds go back the way they were sold", () => {
  assert.deepEqual(run(both, 220, 100, pack(-2), pack(1)), [11, 100])
  assert.deepEqual(run(both, 220, 100, unit(-30), unit(30)), [12, 100])
})

test("sold below zero and refilled", () => {
  assert.deepEqual(run(both, 0, 0, unit(-5)), [0, -5])
  assert.deepEqual(run(both, 0, 0, pack(-2)), [-2, 0])
  assert.deepEqual(run(both, 0, 0, unit(-5), pack(2)), [1, 5])
  assert.deepEqual(run(both, 0, 0, pack(-2), unit(25)), [0, 5])
})

test("units without a split move whole packs first; all of it leaves nothing", () => {
  assert.deepEqual(run(both, 220, 100, { delta: 25 }), [14, 105])
  assert.deepEqual(run(both, 220, 100, { delta: -220 }), [0, 0])
})

test("a count sets the loose units, also when the total stays", () => {
  assert.deepEqual(run(both, 220, 0, { delta: 0, looseTarget: 100 }), [12, 100])
})

test("pack-only and single products", () => {
  assert.deepEqual(run(packOnly, 100, 0, { delta: -1, looseDelta: -1 }), [9, 9])
  assert.deepEqual(moveSplit(single, { qty: 5, delta: 1 }), { loose_qty: null, loose_moved: null })
})

test("stockInUnits: packs × size + loose must be the qty", () => {
  assert.deepEqual(stockInUnits(both, { number_of_packs: 12, loose_units: 100, qty: 220 }), { qty: 220, loose: 100 })
  assert.deepEqual(stockInUnits(both, { number_of_packs: 12, loose_units: 100 }), { qty: 220, loose: 100 })
  assert.throws(() => stockInUnits(both, { number_of_packs: 12, loose_units: 100, qty: 200 }), /qty must be 220/)
  assert.throws(() => stockInUnits(packOnly, { number_of_packs: 1, loose_units: 1 }), /whole packs/)
  assert.throws(() => stockInUnits(single, { number_of_packs: 1 }), /not a pack product/)
  assert.deepEqual(stockInUnits(single, { qty: 7, number_of_packs: 0, loose_units: 7 }), { qty: 7, loose: undefined })
  assert.deepEqual(stockInUnits(both, { qty: 220 }), { qty: 220, loose: undefined })
  assert.deepEqual(stockInUnits(both, { qty: 3, stock_unit: "pack" }), { qty: 30, loose: 0 })
})
