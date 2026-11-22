# Picking Guided Scan Mode (傻瓜式揀貨嚮導)

Date: 2026-12-01
Status: draft
Area: `apps/pda` picking unified detail page (`pages/picking/unified/[id].vue`, `composables/usePickingScanSession.ts`, new `components/picking/GuidedPickView.vue`)

## Problem

The current picking scan page shows the full item list plus a small shelf-context banner. Operators must figure out for themselves which shelf to walk to next, and scan failures (duplicate code, unreadable code, wrong part) surface only as a transient toast — a fast scan gun plus a vanishing toast means the operator keeps repeating the wrong action.

## Goal

An opt-in **guided mode** on the same picking order page that walks the operator step by step:

1. A prominent "開始揀貨" (Start picking) button.
2. The screen directly shows the next location to go to (shelf / dock carton step).
3. After scanning the location's QR, the screen shows exactly what to scan and how many.
4. When one location is done, the page prompts for the next location — and so on.
5. Any failed scan opens a **blocking dialog** (not a toast) that the operator must confirm before continuing.

## Non-goals

- No backend changes. All data (allocations with `lot.shelfCode`, dock `boxId` = ctn_no, `receiving.batchNo`) already arrives in `GET /picking-orders/:id`.
- No flow-config knob. Guided mode is a client-side UI mode; the preference is remembered per device in localStorage.
- The free-form list mode (today's UI) stays available and untouched.
- `lot.boxId` is unused in guided mode (boxId is no longer a real field on shelves); shelf steps key on `shelfCode` only. Existing free-mode scan routing keeps working as-is.

## Design

### Mode switch

- The unified detail footer gains a "Guided picking / 開始揀貨" toggle button (only when the order is actionable and not complete).
- `localStorage["pda-guided-picking"]` remembers the last choice; guided mode auto-restores on the next order.
- In guided mode the item list collapses into a progress summary; the free list remains reachable via a "list view" link (non-blocking, leaving guided mode for the visit).

### Location steps (the walk order)

A computed `guidedSteps` groups the order's un-scanned demand by location and sorts:

- **Shelf steps** (allocations with `lot != null`): grouped by `lot.shelfCode`, **sorted by shelfCode name ascending** (temporary rule — the user will supply a physical route ordering later, covering **shelf steps only**; dock steps stay on the batchNo/ctnNo rule. The comparator is isolated in one function for a future swap).
- **Dock steps** (allocations with `lot == null`, dock/receiving source): grouped by `receivingOrderId` + `boxId` (carton no), **sorted by receiving order batchNo, then carton no**. Carton-less dock allocations fall into one "receiving area" step.
- Allocation rows are netted against already-scanned qty (bound packages / aggregate scan record) and in-flight queued rows; a step disappears the moment its remaining qty hits 0, and the page advances automatically.
- Internal-transfer-promise allocations (`transfer != null`) are not pickable — excluded from steps with an informational line.

### Step lifecycle

- **Step card (go-to state):** large shelfCode (or "dock: batch no / carton no"), remaining item count and total qty for that location. A big "I'm here — scan the shelf" prompt. Scanning the shelf QR (existing `openBoxPick` require-* path / `matchCartonAllocations` for dock cartons) transitions to the pick state.
- **Pick state:** the page lists the parts of this location still needed (part no, demand qty per part, remaining qty) and counts down live as scans commit (existing auto-apply drain already updates the order). Partial-qty leftovers (FIFO split across locations) simply move to the next step covering the same part.
- When the location's remaining qty reaches 0 (or the whole order completes), a completion cue (existing beep + a "next location" card or the finish button) shows. `PickFromBoxDialog` interactions in off-mode keep working inside the guided pick state (the dialog itself becomes the pick screen for that box).

### Blocking failure dialog

`deliverScan`'s failure branch (and `handleParsed`/`handleQrOrBoxScan` non-ok results) currently `showToast`s. New shared composable `useScanBlockDialog`:

- On failure, open a modal: raw scanned value, decoded identity when available, the failure reason (duplicate scan / not on this order / cannot decode / shelf mismatch …), and a single confirm button. Sound + (native) vibrate to match the existing error beep.
- Hardware-scan intake pauses while the dialog is open. The dialog closes **only on manual confirm** — a newly scanned code while the dialog is open is ignored, so the operator must acknowledge the failure every time (user decision 2026-12-01).
- Applies to **both** modes (free list mode gets the same dialog); success toasts stay toasts.

## Risks / notes

- Auto-apply drain + guided UI share the same queue; guided mode adds presentation only, so rollback = remove the mode toggle.
- Sorting by shelfCode string is a placeholder; the comparator is the single seam for the future route ordering.
