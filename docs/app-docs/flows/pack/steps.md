# Pack — steps

1. **Queue** (`/pack`) — pick-finished, label-clear orders with remaining
   pack work; progress + lock holder per row.
2. **Order pack page** (`/pack/:id`) — work-lock acquired on open
   (409 `lock_held` shows the holder).
   1. Progress header (packed/total, remaining count).
   2. Current-box banner — switch from the box list (new or existing),
      create a new empty box.
   3. Scan stream — hardware scanner or ScanFab; each raw is decoded
      client-side and sent with `{raw, boxId, identity}`; the server
      credits + boxes atomically (409 messages rendered as-is).
   4. Pick-truth groups per part + batch with per-package rows (box,
      credited qty) — the double-check display.
   5. Box cards with contents; per package: move to another box / out of
      the box; per box: print outer label, (empty boxes: delete).
   6. Box per item（每件一箱模式）— a toggle under the box actions: when ON,
      every scan creates its own fresh box server-side (one scan, one box;
      no current-box needed; persists via localStorage). For already-scanned
      rows, the selection bar above the box list still offers 全選掃描 +
      已選逐件分箱 (one new box per selected scan, one transaction).
   7. Completion — when every package is packed the scan reports
      `orderComplete`, the lock releases, the order leaves the queue; the
      page shows the done state.
3. **Label mode** — inner-label orders need no separate label step: the one
   scan verifies the printed label (already-used labels reject), hard-compares
   part/COO/date code, and packs.

## Labeling gate (spec 2026-11-28-labeling-apply-verify)

Orders that printed inner labels (細標籤) pack only after the labeling stage
applied them (貼標驗證). Scanning on the pack page while labels are un-applied
rejects with「仲有 N 張標籤未貼」— finish the labeling stage first. Applied
packages pack in ONE scan per reel (full qty; no MOQ chunks at pack — MOQ
lives in printing + labeling).
