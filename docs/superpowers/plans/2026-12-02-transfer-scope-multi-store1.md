# Transfer allocation scope: multi-org sub-inventory disambiguation — plan

Date: 2026-12-02
Spec: `docs/superpowers/specs/2026-12-02-transfer-scope-multi-store1-design.md`

1. Rewrite `transferFromScope` (`src/db/internalTransferAllocate.ts`) as
   async: when `receivingSubInventoryRules` has a group covering the order's
   `from_org_id`, keep that org and resolve the sub via that group's rules
   (ruleRef = order_no else po_no), validating the stamp against `org_info`
   and falling back to the raw synced sub when invalid; offices with no rule
   group keep the tn conversion unchanged.
2. Update the three call sites to await: the allocation engine (inside its
   tx), the PDA scanned-shelf fallback (`internalTransferPicking`), and the
   admin availability dialog (`partAvailability`).
3. Regression test: a 143/STORE1 transfer with an org-2 group also listing
   STORE1 must allocate from (143, STORE1), not the org-2 partition.
4. Verify: `tsc` build, internal-transfer/picking/receiving/allocation test
   suites, then deploy to 192.168.3.99 and re-run Re-allocate on order
   23678519.
