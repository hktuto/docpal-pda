import { test } from "node:test";
import assert from "node:assert/strict";
import { lotExactDate } from "./lotExactDate.js";
import { toWeekConventionDateCode } from "./dateCode.js";

// Exact-date recovery for the Sunday week-convention render (spec
// 2026-12-02-datecode-week-convention-design.md). Pure unit tests — no DB;
// [] deliberately selects the codec's seeded/default KOA periods.

const REF = new Date(2026, 9, 22); // 2026-10-22 local calendar

test("lotExactDate: KOA month counter + day resolves the exact date", () => {
  // Counter 20 = 2026-10 (10 = 2025-12); day digits 04.
  assert.equal(lotExactDate("KOA", "2004H713", [], REF), "2026-10-04");
  assert.equal(lotExactDate("koa", "2004H713", [], REF), "2026-10-04");
});

test("lotExactDate: NCC lot and COPAL/NIDEC serial YMMDD prefixes", () => {
  assert.equal(lotExactDate("NCC", "6100412345678", [], REF), "2026-10-04");
  assert.equal(lotExactDate("COPAL", "61004ABC", [], REF), "2026-10-04");
  assert.equal(lotExactDate("NIDEC", "61004ABC", [], REF), "2026-10-04");
});

test("lotExactDate: unsupported brands and malformed/impossible dates fall back", () => {
  assert.equal(lotExactDate("TE", "26374", [], REF), null); // YYWWD day was dropped at decode
  assert.equal(lotExactDate("KOA", "not-a-lot", [], REF), null);
  assert.equal(lotExactDate("NCC", "61004123", [], REF), null);
  assert.equal(lotExactDate("COPAL", "61304ABC", [], REF), null);
  assert.equal(lotExactDate(null, "2004H713", [], REF), null);
  assert.equal(lotExactDate("KOA", null, [], REF), null);
});

test("Sunday-produced KOA lot renders its actual Sunday week, not the anchor week", () => {
  const exactDate = lotExactDate("KOA", "2004H713", [], REF);
  // 2026-10-04 is Sunday of ISO week 40, but opens Sunday week 41.
  assert.equal(toWeekConventionDateCode("2640", { convention: "sunday", exactDate }), "2641");
  assert.equal(toWeekConventionDateCode("2640", { convention: "sunday" }), "2640");
});
