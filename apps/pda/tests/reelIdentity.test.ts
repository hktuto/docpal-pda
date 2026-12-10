import { describe, it, expect } from "vitest";
import { buildReelIdentity } from "~/utils/reelIdentity";

// Client mirror of apps/backend/src/db/reelIdentity.ts — identity rule
// (owner decision 2026-12): part + lot + serial + qty; a different qty is a
// DIFFERENT identity, never blocked as a duplicate. Lot-component fallback:
// when the template decodes no lot code the date code stands in as the lot
// (KOA and similar brands — its "lot" segment IS the date code).

describe("buildReelIdentity", () => {
  it("builds part|LOT|SERIAL|qty from four complete fields", () => {
    expect(
      buildReelIdentity({ partNo: "RK73H1JTTD1002F", lotCode: "1223", serialNo: "S606", qty: 300 })
    ).toBe("RK73H1JTTD1002F|1223|S606|300");
  });

  it("falls back to the date code as the lot component when lotCode is empty (2026-12 KOA leak)", () => {
    // Owner's regression: two KOA QR variants of one reel differing only in
    // the tail segment — part 0603Y5VCT334Z / qty 13 / dateCode 2207 /
    // serial LABMXCPT2VU0, no lotCode — must produce the SAME identity so a
    // raw-based guard miss becomes an identity hit.
    const koa = { partNo: "0603Y5VCT334Z", dateCode: "2207", serialNo: "LABMXCPT2VU0", qty: 13 };
    expect(buildReelIdentity(koa)).toBe("0603Y5VCT334Z|2207|LABMXCPT2VU0|13");
  });

  it("a different qty is a different identity", () => {
    expect(
      buildReelIdentity({ partNo: "0603Y5VCT334Z", dateCode: "2207", serialNo: "LABMXCPT2VU0", qty: 14 })
    ).not.toBe(
      buildReelIdentity({ partNo: "0603Y5VCT334Z", dateCode: "2207", serialNo: "LABMXCPT2VU0", qty: 13 })
    );
  });

  it("an explicit lotCode wins over the dateCode fallback", () => {
    expect(
      buildReelIdentity({ partNo: "P1", lotCode: "LOT9", dateCode: "2207", serialNo: "S1", qty: 5 })
    ).toBe("P1|LOT9|S1|5");
  });

  it("a KOA reel with NO lot AND no date decodes to NULL identity → the raw key guards it (2026-12-09 fix)", () => {
    // BUG fix 2026-12-09: scanned ad-hoc items no longer inherit today's
    // date code, so a KOA label like `:MPN::54:X::S606:KOA+MPN` (no lot, no
    // date) stages dateCode NULL. There is nothing to fall back on for the
    // lot component → identity NULL → the caller's whole-raw comparison
    // decides: the identical raw string is blocked on a rescan; raw-tail
    // variants of the same physical label are NOT blocked (unchanged from
    // before the fix — the today-default never entered the identity, which
    // was computed before the default was applied).
    const koa = { partNo: "RK73H1JTTD1002F", dateCode: null, serialNo: "S606", qty: 300 };
    expect(buildReelIdentity(koa)).toBeNull();
    // Same input with a defaulted (today) date code would have produced an
    // identity — the fix must NOT silently create one, or dedup keys would
    // change with the scan date.
    expect(buildReelIdentity({ ...koa, dateCode: "5026" })).toBe("RK73H1JTTD1002F|5026|S606|300");
  });

  it("returns NULL when any component is still missing (raw fallback applies)", () => {
    expect(buildReelIdentity({ partNo: "P1", lotCode: "L", serialNo: "S1", qty: 5 })).not.toBeNull();
    expect(buildReelIdentity({ partNo: "", lotCode: "L", serialNo: "S1", qty: 5 })).toBeNull();
    expect(buildReelIdentity({ partNo: "P1", serialNo: "S1", qty: 5 })).toBeNull();
    expect(buildReelIdentity({ partNo: "P1", lotCode: "L", qty: 5 })).toBeNull();
    expect(buildReelIdentity({ partNo: "P1", lotCode: "L", serialNo: "S1" })).toBeNull();
    expect(buildReelIdentity({ partNo: "P1", lotCode: "L", serialNo: "S1", qty: 0 })).toBeNull();
    expect(buildReelIdentity({ partNo: "P1", lotCode: "L", serialNo: "S1", qty: 1.5 })).toBeNull();
  });

  it("is case/whitespace-insensitive on part/lot/serial", () => {
    expect(
      buildReelIdentity({ partNo: " p1 ", lotCode: " lot9 ", serialNo: " s1 ", qty: 5 })
    ).toBe(buildReelIdentity({ partNo: "P1", lotCode: "LOT9", serialNo: "S1", qty: 5 }));
  });
});
