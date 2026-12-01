# 手動輸入收貨 (Manual entry receiving) — design

Date: 2026-11-25

> **CN amendment 2026-12-01** — `2026-12-01-cn-receiving-shared-scan-design.md`:
> CN manual box-count/per-box commits now carry `clientScanId` +
> `source:'manual'` and retain the exact body for uncertain-outcome retry.
> Raw/serial are still omitted, so intentional manual repeats remain allowed.
> The shared modal enables this pending/retry UI only for CN scan.

## Problem

Products don't always carry a QR code, and camera OCR is slow. Operators need a
way to key in the label fields by hand and still credit the receiving flow the
same way a scan does.

## Decision

- **No 庫位 field at receiving** — shelf assignment stays with put-away, same
  as the existing scan path (user decision 2026-11-25).
- Reuse the existing scan endpoints; **no backend change**. Both already
  accept explicit fields with no `raw`:
  - Standard receiving: `POST /receiving-orders/:id/scan` with
    `{partNo, qty, dateCode, coo, cow}` (manual scans without raw/serial skip
    label dedup — repeated manual entries are allowed; `receiving.ts` scan
    docblock).
  - CN scan task: `POST /receiving-cn/scan-tasks/:id/scan-aggregate` with
    `{partNo|wclItemNo, qty, dateCode, coo, cow}` (no raw).
- One shared PDA component `components/ManualEntryModal.vue`, first wired into
  the two receiving pages; picking (`/picking-items/:id/scan` already accepts
  explicit `scanned*` fields) and verify follow later with the same component.

## Modal UX (matches the 2026-11-25 mockup)

- Part No: dropdown of the order's items (label = wclItemNo || partNo).
- Date Code: free text. COO / COW: `CountrySelect` (country_list master).
- QTY/盒: positive integer.
- Two modes:
  - **手動輸入箱數**: enter 箱數; 完成 submits once with
    `qty = QTY/盒 × 箱數`.
  - **掃碼輸入**: any hardware/camera scan = +1 box of QTY/盒 for the selected
    part; each box commits immediately (server stays the source of truth);
    the modal lists the committed records and the running total; 完成 closes.
- Scanned raw values are NOT sent in 掃碼輸入 mode — the labels scanned here
  are the ones that failed decode in the first place; the fields above are the
  source of truth.

## Out of scope / later phases

- Picking + verify/pack manual entry (same component, different commit call).
- 庫位 on manual entry (put-away stage owns it).
