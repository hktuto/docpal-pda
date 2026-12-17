# Goods-verify nightly generation cron — design

Date: 2026-07-23
Status: draft

## Problem

Goods-verify day-end tasks are generated only when someone presses the
generate button in the web app (`POST /goods-verify-tasks/generate`). Nobody
presses it → no verification tasks next morning.

## Decision

Nightly server-side scheduler in the long-running entry (`src/server.ts` —
never runs on Vercel, where generation stays manual):

- New module `apps/backend/src/jobs/goodsVerifyDayEnd.ts`:
  - `runGoodsVerifyDayEnd(db)` — calls `generateGoodsVerifyTasks` for
    **two dates**: DB `CURRENT_DATE - 1` and DB `CURRENT_DATE`. Movement rows
    are bucketed by the DB server's date (session UTC) while the fire time is
    local midnight, so the just-ended business day can span two DB dates;
    both runs are idempotent via the `(task_date, inventory_lot_id)` unique
    index, and together they cover the whole business day in any timezone.
  - `startGoodsVerifyDayEndCron(db)` — `setTimeout` to the next local 00:00,
    re-armed after each run (no cron dependency); timer is `unref`'d; errors
    are logged, never thrown. Runs once at boot as catch-up (idempotent) so a
    server that was off at midnight still generates. Disable with
    `GOODS_VERIFY_CRON=off`.
- `src/server.ts` starts it next to `pruneEvents`.

The manual `POST /goods-verify-tasks/generate` endpoint and the web button
stay — the cron just makes the nightly run automatic.

## Out of scope

- Vercel scheduled functions (hosted dev stays manual).
- Configurable fire time / timezone.

## Testing

- `src/db/goodsverify.test.ts`: seed a lot movement with `txn_at` yesterday →
  `runGoodsVerifyDayEnd` creates a task dated yesterday; re-run creates none
  (idempotent).

## 2026-12-08 update — nightly HK wipe interaction (no fire-time change)

The nightly HK upstream stock re-import **wipes `inventory_transactions`
entirely** (observed on prod: the table only ever holds the current day's
rows). Container images run with no `TZ` env, so the DB session and the
backend both run on UTC: the cron fires at 00:00 local = 00:00 UTC
(08:00 HKT) and movements are bucketed by UTC date (`txn_at::date`).

Race analysis (wipe starts 21:00 HKT = 13:00 UTC; GPD schedule backup 20:30
/ restore 21:30, earlier observation was an 18:30 HKT wipe):

- **Without a transaction restore**, the 13:00 UTC wipe deletes every movement
  of the current UTC day before the 00:00 UTC cron can read them — goods-verify
  tasks silently lose the whole 08:00–21:00 HKT business window every day.
- **Moving the fire to 20:45 HKT (12:45 UTC) does NOT fix it**: the
  `(task_date, shelf_code)` unique index makes the second daily generation a
  no-op, so tasks created at 12:45 UTC with a partial movement set would
  permanently miss the 12:45–24:00 UTC (20:45–08:00 HKT) slice. It trades an
  08:00–21:00 HKT gap for a daily 20:45–08:00 HKT gap.
- **Decision**: keep the cron at local (UTC) midnight and restore the wiped
  transactions instead — `scripts/reconcile-allocations-after-wipe.mjs`
  snapshots the full transaction table in the 20:30 HKT backup and reinserts
  it (original ids, rematched lot/receiving FKs) in the 21:30 HKT restore,
  finishing hours before the 00:00 UTC cron reads the ledger. The fire-time
  stays `setTimeout` to next local midnight; the boot catch-up remains
  idempotent (ON CONFLICT DO NOTHING), and no double-run concern arises since
  the schedule itself is unchanged.

Effective nightly order (all HKT): 20:30 allocation+transaction backup →
21:00 wipe starts (lot rebuild observed ~5 min) → 21:30 restore (completes
within ~30 min) → 08:00 next day (00:00 UTC) goods-verify cron reads the
restored, complete UTC-day ledger.

## 2026-12-17 update — NCC date-code conversion as the final nightly step

The upstream re-import writes NCC lots (`wcl_item_no LIKE 'NCC%'`) with MMYY
date codes while canonical storage is YYWW, and both restore scripts match
lots by business key (which includes `date_code`) — so the conversion must
run AFTER the restore, as the last step of the night:
`scripts/convert-ncc-datecodes-after-restore.ts --warehouse <hk|sz>
--after <same 20:30 backup ISO> --apply` (SZ schedule mirrors HK). The script
gates on the owner's upstream-sync check — no `inventory_lots` row newer than
the backup instant means upstream did not sync: it prints「upstream 沒有 sync
新數據」and exits 3 for the scheduler to notify the owner (it never sends
notifications itself). Full contract, detection rule and data findings in the
script header; logic under test in `src/db/nccDateCodeConvert.test.ts`.
