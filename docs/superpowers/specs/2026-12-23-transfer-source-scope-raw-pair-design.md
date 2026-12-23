# Transfer source scope: raw from_ pair, share-group widened — design

Date: 2026-12-23
Status: implemented
Owner decision: 2026-12-23 (live HK incident MC2612-0024, manually worked
around with a temporary flow-config pattern before this fix)

## Problem

`transferFromScope`'s own-group branch re-resolved the source sub from the
order's `order_no` / `additional_data.po_no` through
`receivingSubInventoryRules`. Live HK transfer `MC2612-0024`
(`01MAG7W1VZM330WR8ZP8E0Y222`, item RK73H1JTTD 3652F, qty 75,000) synced a
raw from pair of **(140, HUAWEI)** — exactly where the lot sits (200,000
available) — but order_no `MC2612-0024` matched no org-140 pattern, the
group default `STORE1` won, and the scope became (140, STORE1): the
140/HUAWEI lot showed `matched:false` and the order could not allocate.
Every own-group order whose order_no/po_no carries no matching pattern hits
this (20+ live MC/DN orders from 140/143/220 sync HUAWEI / HUAWEI-CAR /
SZHK1 / GZHK1 / SHHK1 / THNE2 / THHK2 raw pairs).

## Owner rule (2026-12-23)

The internal transfer **source never looks at order_no / po_no**. The
source scope IS the order's raw synced from_ pair (from_org_id +
from_sub_inventory_code); matching reaches sibling stock through
`sub_inventory_share_members` widening (already built into
`loadLotSources` / `loadTransferReceivingSources` / the availability
dialog's `locationMatches`).

## Decisions

1. **Own-group branch → raw pair, unconditionally.** When
   `receivingSubInventoryRules` has a group covering `from_org_id`,
   `transferFromScope` returns the raw pair with no rule resolution and no
   `org_info` validation (the old validation existed only to catch the
   rule-resolved `"DEFAULT"` sentinel — raw pairs are never sentinel
   values; an invalid pair simply matches nothing and is surfaced to the
   admin). `transferFromScope` becomes sync (no DB access).
2. **Non-own-group branch keeps the tn conversion, `ruleRef = null`.**
   Foreign offices whose stock intentionally lives in another org's
   partition (spec 2026-09-03: 7/SZHK2 → 143) still convert via
   `pickingFromSubinventoryOrgs` keyed on the code, but the sub now comes
   from the converted org's rule-group **default** (raw-code fallback when
   the group has no default) — no po_no pattern matching, same owner rule.
   Under the live HK config this is byte-identical to the old behavior
   (converted orgs 143/220 patterns never matched transfer refs); the
   2026-09-03 spec's pattern-based sub scenario (e.g. a 143 rule group
   with `329* → GZHK2`) is retired for transfer SOURCES — flagged in
   "Old-spec interaction" below.
3. **Picking demand side unchanged.** `resolveDemandLocation` (tn picking
   items) keeps its order_no/po_no chain — out of scope per owner.
4. **Link dialog aligned with the engine (same-day finding).**
   `listPickablePickingOrders` (admin transfer item → pickable picking
   orders) matched the supply pair against the picking order's RAW pair.
   For a tn picking order the raw pair is the DESTINATION (HK 2026-12-23:
   GZ-26120141 raw (14, GZSZ) vs supply pair (143, STORE1)) so the linked
   order never appeared. The dialog now resolves each picking item's
   demand pair with the engine's `resolveDemandLocation` before the
   `transferSupplyPairMatches` check.

### Supply-pair layer — verified already aligned (no code change)

`resolveTransferSupplyPair` (to_sub wins, else rule conversion over
to_org/item po_no — 2026-12-16 owner-approved precedence) and the
picking-supply matching stayed as-is. Verified live against HK prod
(`part-availability` with the incident's pickingItemId): the demand context
resolves to (143, STORE1) and the transfer's supply pair also resolves to
(143, STORE1) — the engine and the availability dialog already match for
the incident's chain; the only real misalignment was the link dialog (fix
4). The incident's own "transferSupply matched=false" observation applied
to the RAW demand pair, not the resolved one.

## Old-spec interaction (checked, no live regression)

- **2026-12-02-transfer-scope-multi-store1** (own-group keeps its own
  partition): still holds, now unconditionally — 143/STORE1 (12,190 live
  orders), 2/STORE1 (17), and all 140/* / 220/* orders resolve to their
  raw pair, which equals the old rule-resolved pair whenever the old
  resolution succeeded, and is strictly more correct when it didn't.
- **2026-09-03-picking-from-subinventory-orgs** (tn conversion): the
  conversion branch survives for offices with no own rule group (live:
  5/SHHK2 ×7, 7/SZHK2 ×40, 14/GZHK2 ×6 → all convert to (143, STORE1),
  unchanged). The retired part is only the po_no-driven SUB resolution
  inside that branch; the 2026-09-03 worked example's ruleRef behavior is
  superseded for transfer sources by this spec (the raw-code fallback
  produces the same converted sub in that example's config shape).
- **Known consequence to watch (config, not code):** a raw sub with NO
  share-group membership and no stock at its exact pair can no longer
  reach the group default's partition. Live case: 140/THNE2
  (MC2610-0011, RK73H1JTTD 9103F etc.) — stock sits at (140, STORE1), the
  old default-resolution found it, the raw scope will not until
  `(140, THNE2)` joins the MCE share group in `sub_inventory_share_members`
  (same mechanism the 2026-12-18 HK share-group seeding used). Owner to
  confirm the config row.

## Tests

`internalTransferAllocate.test.ts`: own-group raw pair wins over both the
group default and a po_no pattern (MC2612-0024 shape); raw pair reaches
sibling stock via share members; tn conversion ignores the order's po_no
(ruleRef=null); the existing own-partition / local-raw / tn-parity tests
keep passing. Link dialog: a tn picking order matches via its resolved
demand pair while a from_sub-less control stays hidden.
