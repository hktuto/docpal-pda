import { test } from "node:test";
import assert from "node:assert/strict";
import { buildProductReelIdentity, buildReelIdentity } from "./reelIdentity.js";

// Pure unit tests — no database. Identity rule (owner decision 2026-12):
// part + lot + serial + qty, four equal fields = the SAME label; a different
// qty is a different identity, never a duplicate. Lot-component fallback:
// when the template decodes NO lot code, the date code stands in as the lot
// (KOA and similar brands — its "lot" segment IS the date code).

test("full four-field identity (part|LOT|SERIAL|qty)", () => {
  assert.equal(
    buildReelIdentity({ partNo: "RK73H1JTTD1002F", lotCode: "1223", serialNo: "S606", qty: 300 }),
    "RK73H1JTTD1002F|1223|S606|300"
  );
});

test("date-code lot fallback: a label with no lotCode builds an identity from its dateCode", () => {
  // Owner's 2026-12 regression: both KOA QR variants of one label decode
  // part 0603Y5VCT334Z / qty 13 / dateCode 2207 / serial LABMXCPT2VU0 and no
  // lotCode — they must produce the SAME identity so the duplicate guard
  // catches the second raw.
  const koa = { partNo: "0603Y5VCT334Z", dateCode: "2207", serialNo: "LABMXCPT2VU0", qty: 13 };
  assert.equal(buildReelIdentity(koa), "0603Y5VCT334Z|2207|LABMXCPT2VU0|13");
  assert.equal(buildReelIdentity({ ...koa }), buildReelIdentity({ ...koa, }));
});

test("an explicit lotCode wins over the dateCode fallback", () => {
  assert.equal(
    buildReelIdentity({ partNo: "P1", lotCode: "LOT9", dateCode: "2207", serialNo: "S1", qty: 5 }),
    "P1|LOT9|S1|5"
  );
});

test("any still-missing component → NULL (legacy raw fallback applies)", () => {
  assert.equal(buildReelIdentity({ partNo: "P1", dateCode: "2207", serialNo: "S1", qty: 5 }), "P1|2207|S1|5"); // dateCode fallback fills the lot
  assert.equal(buildReelIdentity({ partNo: "P1", serialNo: "S1", qty: 5 }), null); // no lot/date
  assert.equal(buildReelIdentity({ partNo: "P1", lotCode: "L", qty: 5 }), null); // no serial
  assert.equal(buildReelIdentity({ partNo: "P1", lotCode: "L", serialNo: "S1" }), null); // no qty
  assert.equal(buildReelIdentity({ partNo: "P1", lotCode: "L", serialNo: "S1", qty: 0 }), null);
  assert.equal(buildReelIdentity({ partNo: "P1", lotCode: "L", serialNo: "S1", qty: -1 }), null);
  assert.equal(buildReelIdentity({ partNo: "P1", lotCode: "L", serialNo: "S1", qty: 1.5 }), null);
  assert.equal(buildReelIdentity({ partNo: "", dateCode: "2207", serialNo: "S1", qty: 5 }), null);
});

test("case/whitespace-insensitive on lot + serial, part normalization applies", () => {
  assert.equal(
    buildReelIdentity({ partNo: " p1 ", lotCode: " lot9 ", serialNo: " s1 ", qty: 5 }),
    buildReelIdentity({ partNo: "P1", lotCode: "LOT9", serialNo: "S1", qty: 5 })
  );
});

// ---------------------------------------------------------------------------
// PRODUCT-reel identity (owner 2026-12-21, KOA 三段規矩): part + lot + serial —
// the serial alone is not unique across the order; the lot may be EMPTY
// (empty middle-segment sentinel, no dateCode stand-in here) and there is NO
// qty component. Missing part or serial → NULL (冇 serial 放行).
// ---------------------------------------------------------------------------

test("product identity: three segments part|LOT|SERIAL", () => {
  assert.equal(buildProductReelIdentity({ partNo: "RK73H1JTTD1002F", lotCode: "L2603A", serialNo: "S111" }), "RK73H1JTTD1002F|L2603A|S111");
});

test("product identity: empty lot → empty middle segment (sentinel)", () => {
  assert.equal(buildProductReelIdentity({ partNo: "P1", lotCode: null, serialNo: "S1" }), "P1||S1");
  assert.equal(buildProductReelIdentity({ partNo: "P1", lotCode: "  ", serialNo: "S1" }), "P1||S1");
});

test("product identity: missing part or serial → NULL (no dedup, 冇 serial 放行)", () => {
  assert.equal(buildProductReelIdentity({ partNo: "P1", serialNo: "S1" }), "P1||S1");
  assert.equal(buildProductReelIdentity({ partNo: "", serialNo: "S1" }), null);
  assert.equal(buildProductReelIdentity({ partNo: "P1", lotCode: "L", serialNo: "" }), null);
  assert.equal(buildProductReelIdentity({ serialNo: "S1" }), null);
});

test("product identity: case/whitespace-insensitive lot + serial, different lot = different identity", () => {
  assert.equal(
    buildProductReelIdentity({ partNo: " p1 ", lotCode: " lot9 ", serialNo: " s1 " }),
    buildProductReelIdentity({ partNo: "P1", lotCode: "LOT9", serialNo: "S1" })
  );
  assert.notEqual(
    buildProductReelIdentity({ partNo: "P1", lotCode: "L1", serialNo: "S1" }),
    buildProductReelIdentity({ partNo: "P1", lotCode: "L2", serialNo: "S1" })
  );
});
