# Internal Transfer PDA — grouped batch pick-and-shelve design

Date: 2026-12-01
Status: approved for implementation

## Problem

The internal-transfer PDA flow currently requires operators to pick every allocation row, finish the whole order, and then shelve each part/date-code group. Long orders and repeated date codes make the three-phase flow slow and force unnecessary walking.

## Decision

Replace the normal operator flow with one continuous, WCL-item-grouped list. Operators build a local pending batch using any mix of:

1. **Checkbox (`all`)** — select the exact remaining shelfable quantity not already pending for that group.
2. **Real QR (`qr`)** — the decoded label quantity is authoritative; its identity and batch fields constrain source resolution. Never clamp an excessive label quantity. Missing quantity opens a prefilled manual editor. Explicitly changing the quantity converts the entry to `manual` semantics while retaining the scanned fields.
3. **Manual / Split (`manual`)** — each canonical date-code row has a Split action. The operator enters only the quantity for the current destination; the selected item/date is fixed and the date is matched exactly. An unspecified-date row retains blank-date FIFO behavior.

All modes resolve eligible allocated source stock automatically. There is no source-shelf scan: the only shelf scan is the destination.

The feature is enabled everywhere; no new flow-config on/off knob is added. The entire Advanced / exceptions section—including legacy allocation picking, package removal, issue reporting, and explicit Finish controls—is removed from the PDA detail page. Their backend endpoints and service contracts remain unchanged for compatibility; the PDA now exposes only the grouped batch workflow. Existing issue data can still appear as a read-only banner.

## Operator flow

- One card per server-issued WCL-item group (fallback normalized part key), with repeated order lines collapsed and one Split action per canonical date code. Existing unshelved packages contribute their dates too, including package-only remainders.
- Search, hide-completed, pending-entry edit/remove, and a sticky selection summary support long lists.
- A checkbox adds one remainder entry after accounting for that group's QR/manual entries. Unchecking removes only that remainder entry; individual QR/manual entries remain independently removable.
- Split opens the quantity editor with item and date locked. Canonical detail dates are converted back to the warehouse label/manual format before the request; lossy per-brand month/day display values are never posted.
- With pending entries, the next shelf scan is the destination. No source context is captured or required for normal all/QR/manual entries.
- Camera and hardware scans share the same router. Page scanning is disabled while entry/review dialogs are open.
- Destination scan sends the entire batch to a read-only preview. The review shows the exact automatically resolved source/item/date/lot portions and destination. Raw allocation/package quantities are not presented as exact per-date eligible limits; the server rejects an insufficient compatible quantity without clamping.
- Confirm commits once. A known failure retains the batch. Success or receipt replay clears only the committed batch. A network-unknown outcome freezes the exact request and retries with the same batch ID.
- One destination shelf per batch. To split one item/date across shelves, confirm the first quantity, then enter another quantity and scan the next shelf.
- Auto-finish occurs only when every item is fully picked and outstanding promises are covered. The PDA no longer exposes issue-based short-close or explicit Finish; the backend behavior remains for compatibility.

## Authoritative shelfable quantities

For each active, non-cancelled transfer item:

- `A` = remaining `internal_transfer_allocations.qty`.
- `U` = `internal_transfer_packages.qty` where `picking_package_id IS NULL AND shelf_code IS NULL`.
- `D` = diverted/adopted package quantity (`picking_package_id IS NOT NULL`).
- `S` = directly shelved, undiverted package quantity (`shelf_code IS NOT NULL`).
- `R` = outstanding downstream `allocations.qty` naming the transfer item.

Active shelfable quantity is:

```text
E = max(0, A + U - R)
```

Finished-order shelfable remainder is exactly `U`; finish has already consumed the promised packages and stale promise rows must not be subtracted again.

`picked_qty` is not an eligibility input: it includes unshelved, shelved, and diverted packages and is historical after finish consumes promised packages. Group eligibility is the sum of member-item `E`, never `max(0, groupA + groupU - groupR)`.

### Exact promise protection

Per active item:

1. Sort unshelved, undiverted packages by `created_date, id` and protect the earliest `min(U, R)` units. This matches finish's package FIFO.
2. If `R > U`, protect another `R - U` units from allocation FIFO.
3. Only eligible package/allocation suffixes enter batch planning. A promise boundary may split a package: the original row retains the protected unshelved remainder and a clone carries the selected, shelved quantity.
4. Entries consume a shared in-memory snapshot sequentially, so two entries cannot reserve the same units.
5. Group entries retain member-item order. Per item, eligible existing packages are used before newly picked allocations; preview exposes the exact split.

Aggregate `E` does not guarantee that a particular QR/manual batch filter is compatible. If compatible eligible quantity is insufficient, reject the entire entry without clamping.

## Transfer supply after direct shelving

Confirmed active transfer items are picking-allocation supply. Once packages are diverted or directly shelved, those units have left the transfer's future supply. Every active-supply calculation therefore becomes:

```text
X = SUM(package qty WHERE picking_package_id IS NOT NULL OR shelf_code IS NOT NULL)
available for new promises = max(0, item.qty - X - outstanding promises)
```

Apply this consistently in the allocator's scoped/net-all views, manual-promise guard, stock search, and admin part availability. `X` uses one `OR` predicate so an anomalous row carrying both markers is subtracted once.

Promise adoption must only consider `picking_package_id IS NULL AND shelf_code IS NULL` packages. Whole and partial adoption updates retain those guards so directly shelved stock cannot also become picking stock.

## API

### `POST /internal-transfer-orders/:id/batch/preview`

```ts
interface TransferBatchEntryInput {
  entryId: string;
  groupKey: string;
  mode: "all" | "qr" | "manual";
  qty: number;
  partNo?: string | null;
  wclItemNo?: string | null;
  sourceShelfCode?: string | null;
  sourceBoxId?: string | null;
  dateCode?: string | null; // label/manual format; canonicalized once
  lotCode?: string | null;
  coo?: string | null;
  cow?: string | null;
}

interface TransferBatchPreviewRequest {
  batchId: string;
  destinationShelfCode: string;
  entries: TransferBatchEntryInput[];
}
```

`all` carries the exact remainder captured when checked. `qr` requires decoded identity and a valid positive label quantity. QR-to-manual edits retain the scanned batch constraints but no longer claim label quantity semantics. Duplicate entry IDs, off-order groups, cancelled/nonpositive items, invalid quantities, and excess quantities are rejected.

Legacy `sourceShelfCode`/`sourceBoxId` request fields remain accepted and hashed for receipt compatibility, but normal batch source resolution ignores them. The server always resolves eligible allocated sources itself; the fields on returned splits are the actual resolved sources.

Preview returns a versioned SHA-256 `planHash`, total quantity, `willAutoFinish`, and ordered splits containing:

- entry ID/mode/group and transfer item/line;
- quantity and canonical date/lot/COO/COW display snapshot;
- existing package ID, or allocation ID plus source type/source ID/actual source portion and source shelf/box.

An order-level receiving allocation is expanded into its actual receiving-line portions before display. Preview writes nothing.

### `POST /internal-transfer-orders/:id/batch/commit`

Request is the identical frozen preview request plus `planHash`.

Commit re-runs the same planner under the transfer-order lock. A changed plan returns 409 `plan_changed` with no writes. The server never trusts client-selected lot IDs or preview quantities without replanning.

Response contains the batch/plan IDs, total quantity, destination, resulting order status, auto-finish flag, remaining unshelved quantity, and package IDs by entry. Receipt replay returns the stored physical result unchanged.

## Atomic commit

Extract transaction-local primitives from `internalTransferPicking.ts`; do not call its transaction-owning public functions in a client/server loop and do not duplicate the finish algorithm.

Within one transaction:

1. Lock the transfer order and check the batch receipt again after locking.
2. Validate actor, status/work context, destination shelf, and the server-derived normal batch source policy.
3. Replan and compare the hash.
4. For each existing-package portion, conditionally require null shelf/null picking link and sufficient expected quantity. Stamp a whole eligible package or shrink the original and insert a shelved clone. Write only PUT_AWAY destination on-hand credit.
5. For each allocation portion, resolve/debit the actual source, conditionally shrink the reservation, create package rows and the normal source PICK reserved/on-hand pair, then immediately credit the same destination-shelf helper. Recompute affected source lots and transfer items.
6. Add batch ID, entry ID, and entry mode to ledger metadata and write a batch transaction-log entry with exact splits. This distinguishes QR, whole remainder, and manual destination splits in audit without upstream-schema changes.
7. If all active items are fully picked and remaining promises are covered by remaining `U`, run the extracted finish core in the same transaction. Protected promised packages materialize once; shelved/diverted packages do not arrive again. Partial and issue-short orders remain active unless explicitly finished through the legacy action.
8. Synchronize put-away state from final actual `U`, write the receipt, and emit the existing `internal-transfer.updated` event.
9. After commit, run the existing per-promised-order `allocateForPickingOrder` refresh. This remains outside the physical-stock transaction and preserves the existing best-effort result contract.

### Put-away task lifecycle

`syncTransferPutAwayTask` uses actual remaining `U` for finished orders:

- before finish: never create a new task;
- finished with `U > 0`: ensure one pending task exists;
- finished with `U = 0`: complete existing work when shelving history exists; preserve the existing untouched-pending cleanup semantics;
- do not recreate a task merely because total-versus-promised arithmetic changes after finish.

### Destination lots

Follow the effective `inventory_lots_unique_lot` merge key used by shelf exchange: part, date, COO/COW, shelf/null box, and org/sub-inventory. Do not add `lot_code` to the lookup merely because legacy transfer shelving did. Keep an existing target lot's stored lot code while retaining incoming source lot codes on package history and ledger rows. No inventory unique-index migration is included.

## Retry idempotency and concurrency

Add app-owned `internal_transfer_batch_receipts`:

- `id` = client batch ID, primary key;
- transfer order ID, actor ID, request hash;
- physical result and promised-order follow-up data as JSONB;
- created/last-update dates.

Only successful stock commits write receipts. The same batch ID and request hash returns the stored result even after the order finishes. The same ID with another request fails `batch_id_reused`. Promised-order IDs allow safe follow-up retry without repeating stock movement. Retention/pruning is deferred.

`loadTransferForWrite` becomes a real order-row lock. Transfer-own writes and downstream paths that mutate its allocations/packages/promises (diversion, adoption, reversal, allocation changes, cancellation where applicable) use the same lock with deterministic ordering. Conditional lot/allocation/package/receiving-line mutations remain mandatory; plan hashes detect drift but are not concurrency control.

## PDA structure

- `utils/internalTransferBatch.ts`: pure WCL-aware grouping, canonical date-row derivation across allocations/packages, normalized search/filtering, pending remainder/totals, entry conversion, and stale detection.
- `components/internal-transfer/TransferGroupList.vue`: `AppListRow` leading checkboxes, expandable date rows with Split actions, source guidance, and pending-entry edit/remove.
- `components/internal-transfer/TransferEntryDialog.vue`: dedicated prefill/edit dialog with locked group/date for Split, custom quantity, QR date/FIFO editing, and retained scanned fields. The shared `ManualEntryModal` is deliberately unchanged.
- `components/internal-transfer/TransferBatchConfirmModal.vue`: multi-entry review modeled on shelf exchange.
- `pages/internal-transfer/[id].vue`: owns batch state, destination-only scan routing, camera parity, work lock, read-only issue banner, and service orchestration. No Advanced/legacy controls remain.

Service types/adapter expose the new detail fields and preview/commit calls. `useVisibleReload` subscribes to `/internal-transfer-orders`; reload refreshes server state without silently clamping/replanning local entries. Pending entries are marked stale when they no longer fit. Route-leave/refresh warnings protect uncommitted work.

## Deferred

- Persistent local drafts across app restart/device loss.
- Multiple destination shelves in one commit.
- Removal of legacy backend endpoints; their PDA Advanced controls are already removed.
- A new wrong-destination reversal endpoint; existing correction processes remain.
- Receipt pruning/admin UI and a general idempotency framework.
- Shared `ManualModal` draft support and unrelated shared-flow refactors.

## Verification

Backend tests cover grouping eligibility, per-item promise protection, package splits, QR/manual automatic allocated-source resolution without source scans, exact-date constraints, repeated splits into different destinations, mixed atomic batches, exact ledgers, rollback, stale plans, replay/concurrent commits, auto-finish/task state, adoption exclusion, and corrected supply views. Existing transfer/picking/allocation suites must stay green.

PDA Vitest covers grouping/search, date rows across allocations and package-only remainders, pending remainder/no double counting, QR missing/edit behavior, stale reloads, frozen retry, and destination-only adapter bodies.

Run backend tests/typecheck and PDA tests/Nuxt prepare. Browser/device end-to-end UAT is left to the stakeholder.
