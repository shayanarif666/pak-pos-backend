import test from "node:test"
import assert from "node:assert/strict"
import { fitsUnit } from "./stockUnit.util.js"
import { stockInUnits } from "./packSplit.util.js"
import { likeText } from "./like.util.js"

test("a counted unit takes whole numbers only", () => {
  assert.equal(fitsUnit({ unit: "piece" }, 2.5), false)
  assert.equal(fitsUnit({ unit: "bottle" }, -0.5), false)
  assert.equal(fitsUnit({ unit: "piece" }, 3), true)
  assert.equal(fitsUnit({ unit: "piece" }, 0.1 + 0.2 + 0.7), true)
  assert.equal(fitsUnit({ unit: "kg" }, 2.5), true)
  assert.equal(fitsUnit({ unit: "piece", is_weight_based: true }, 2.5), true)
})

test("a weighed pack takes a part of a pack, another pack-only product does not", () => {
  const pack = { title: "Sugar", is_pack_product: true, pack_size: 1, sell_loose: false }
  assert.deepEqual(stockInUnits({ ...pack, is_weight_based: true }, { number_of_packs: 2, loose_units: 0.5 }), { qty: 2.5, loose: 0.5 })
  assert.throws(() => stockInUnits(pack, { number_of_packs: 2, loose_units: 0.5 }), /whole packs/)
})

test("% and _ are searched as typed", () => assert.equal(likeText("5%_a\\"), "5\\%\\_a\\\\"))
