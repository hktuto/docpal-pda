# Raw dedup serial-conditional exemption — owner rule 2026-12-13

## Problem

An operator scanning OKAYA products was blocked with「已掃」(already scanned) on the
second reel. OKAYA QR labels carry **no serial**: the reel identity
(part + lot + serial + qty, `buildReelIdentity`) is NULL → the identity guard is
skipped → the raw-string guards decide. Two different reels of the same part,
lot and qty print **byte-identical raw strings**, so the raw dedup
false-rejected the second physical reel.

## Owner decision (2026-12-13)

**Every decoded QR WITHOUT a serial is exempt from raw dedup.** Raw dedup
applies only to scans that decoded a serial. The over-receipt / over-pick
protection on serial-less scans is the per-line remaining-qty cap (same
authenticity basis as the KOA identity work).

## Scope of change

### DB indexes (migration 0104, idempotent DROP IF EXISTS + re-CREATE)

All raw unique indexes gain `serial_no IS NOT NULL` (pattern already shipped
for `receiving_cn_scan_events` in 0088 — untouched):

| Index | Table | New predicate |
| --- | --- | --- |
| `idx_receiving_scan_labels_order_raw` | receiving_scan_labels | raw IS NOT NULL AND serial_no IS NOT NULL |
| `idx_shelf_box_items_raw` | shelf_box_items | same |
| `idx_pack_scans_order_raw` | pack_scans | serial_no IS NOT NULL |
| `idx_put_away_cn_scan_events_order_raw` | put_away_cn_scan_events | raw IS NOT NULL AND serial_no IS NOT NULL |
| `idx_manual_receiving_session_items_raw` | manual_receiving_session_items | raw IS NOT NULL AND serial_no IS NOT NULL AND removed_at IS NULL |

Two tables lacked a serial column and gained one: `pack_scans.serial_no`,
`manual_receiving_session_items.serial_no` (both nullable text).

### Backend pre-checks (same rule as the indexes)

- `receiving.ts` scanReceivingOrder — raw dup check only when `raw && serialNo`;
  raw-less serial fallback unchanged.
- `putaway.ts` recordPutAwayScan — same split (`raw && serialNo` → raw check;
  `!raw && serialNo` → part-scoped serial check; serial-less raw → no check).
- `pack.ts` scanPack — `pack_scan_duplicate` only when the scan decoded a
  serial; the insert now stores `serial_no`.
- `putawayCn.ts` completeCnPutAway — label-group raw check only when the group
  carries a serial; raw-less serial fallback unchanged.
- `picking.ts` scanPickingOrderReel — the barcode+part guard runs only when
  `input.serialNo` is present; the reel-identity guard is unchanged (already
  serial-conditional by construction).
- `manualReceivingSession.ts` addManualSessionItem — session-wide raw check
  only when the item carries a serial; the item input/state/schema thread
  `serialNo` through (route + PDA payload).
- `receivingCnScan.ts` — already aligned (0088 pattern), untouched.

### PDA client-side guard sets (only serial-bearing raws enter the sets)

- `pages/put-away/[id].vue` — `cnSeenRaws` seeded/staged only for
  serial-bearing labels; carton session guard (`cartonScannedRaws`) kept
  as-is (queue-noise guard, server side is exempt anyway).
- `composables/usePickingScanQueue.ts` — `appliedRaws`/queued-row raw checks
  and `appliedRaws.add` are serial-conditional; carton queue guards kept
  (session double-queue noise, server exempt).
- `pages/ad-hoc-put-away/index.vue` — the raw/serial fallback dedup keys apply
  only when the label decoded a serial (identity guard unchanged).
- `pages/manual-receiving/index.vue` — sends the decoded `serialNo` so the
  backend session-wide guard can be serial-conditional.
- `composables/usePickingScanSession.ts` — already serial-conditional,
  untouched.

## Lost-protection assessment (per owner request)

Serial-less scans lose raw dedup in: receiving scan, standard put-away
staging, pack scanning, CN put-away, CN receiving scan (already exempt),
picking reel scan, manual receiving. In every flow the remaining-qty /
remaining-room cap still prevents over-receipt / over-pick / over-credit; no
flow becomes completely unprotected. Residual risk: a mis-scan of the SAME
no-serial label now silently adds qty again up to the line cap (previously it
was rejected) — operators lose the double-scan feedback on serial-less brands.

## Verification

- Backend full suite 1186/1186 green (single active task, full run allowed).
- PDA vitest 600/600 green; `nuxt prepare` clean; backend tsc clean.
- Migration applied twice on a scratch DB from the test-DB dump — idempotent.
- Remote index definitions verified on HK/SZ/SH prod before writing the
  migration (all three matched the repo lineage).
