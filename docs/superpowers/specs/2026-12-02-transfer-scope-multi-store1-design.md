# Transfer allocation scope: multi-org sub-inventory disambiguation — design

Date: 2026-12-02
Status: implemented

## Problem

Sub-inventory codes are not unique across ERP offices: `STORE1` exists as a
real partition under orgs 2, 140, 143 and 7. `transferFromScope`
(`src/db/internalTransferAllocate.ts`) converts an internal transfer order's
synced `from_` pair through `pickingFromSubinventoryOrgs` **keyed on the
sub-inventory code alone** — so an order synced from 143/STORE1 is converted
to the org-2 group's partition, and the receiving-rule resolution then lands
on the org-2 group's default `"DEFAULT"` (a sentinel, no `(2, DEFAULT)`
`org_info` row). The demand scope becomes `(2, DEFAULT)`, which holds no
stock, while the real sources sit at 143/STORE1 (dock stock from the same PO
plus shelved lots) — live order 23678519 on HK prod allocated 0 of 5 items
despite full availability. 140/STORE1 orders mis-scope the same way.

## Decision

Key the conversion on the **order's own `from_org_id`** when that office has
its own receiving-rule group — receiving confirm-arrival stamps dock stock
per item org, so an office with local stamping rules keeps its stock in its
own partition. Concretely, for internal transfer orders:

1. If `receivingSubInventoryRules` has a group covering `from_org_id`:
   resolve the sub with `matchSubInventoryRule(fromOrgId, ruleRef)` over that
   group (ruleRef = `order_no` else `additional_data.po_no`, unchanged).
   The resolved sub is validated against `org_info` — when it does not exist
   (e.g. the org-2 `"DEFAULT"` sentinel), fall back to the raw synced
   `from_sub_inventory_code`.
2. Offices with **no** receiving-rule group keep the existing tn conversion
   (`resolveFromSubinventoryLocation` over `pickingFromSubinventoryOrgs`,
   including the no-conversion fallback when it resolves to nothing).

So a 143/STORE1 order allocates from (143, STORE1) — dock + shelf stock of
its own office — a 140/STORE1 order from (140, STORE1), and 2/STORE1 stays
raw exactly as before (its rule default is invalid, raw code wins). Offices
whose stock was intentionally mapped into another org's partition via
`pickingFromSubinventoryOrgs` and that have no own rule group (e.g. 7/SZHK2 →
143/STORE1) are untouched.

`transferFromScope` becomes async (one `org_info` existence check) and takes
the caller's `DbOrTx`. All three call sites update: the allocation engine,
the PDA scanned-shelf fallback (`internalTransferPicking`), and the admin
availability dialog (`partAvailability`). The **picking** demand conversion
(`resolveDemandLocation`) is unchanged — a picking item's `from_org_id` is
not stored on the item (the order pair is the destination), so it has no
own-office signal to disambiguate with.

Manual pins and status flows are unaffected; existing allocations are
re-derived on the next Re-allocate.
