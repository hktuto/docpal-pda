# CN receiving scan — shared multi-user pool (phase 1)

Date: 2026-12-01
Status: implemented
Plan: `docs/superpowers/plans/2026-12-01-cn-receiving-shared-scan.md`

Builds on:
- `2026-11-01-cn-receiving-scan-design.md`
- `2026-11-04-cn-receiving-scan-grouping-design.md`
- `2026-11-05-cn-receiving-part-only-scan-matching-design.md`
- `2026-11-25-manual-entry-receiving-design.md`
- CR-046 (individual scan events/removal) and CR-047 (partial flags)

## Problem

Several operators need to receive one `receiving_orders_cn` order at the same
time. Some scan normal labels while others use 手動輸入. The current flow already
has the right high-level shape — each scan commits immediately, the server owns
FIFO credit, scan events record each physical scan, and SSE refreshes other
screens — but it is not safe for concurrent writers:

1. `scanCnTaskAggregate` reads lines and later writes absolute `scan_qty`
   values without an order/item lock. Two scans can read the same old quantity
   and one credit can overwrite the other.
2. Scan, flag, reset, event removal, finalize and admin order reset do not share
   a serialization boundary. A scan can commit across finalize, and two
   finalizers can both pass the initial status check.
3. Duplicate raw rejection is only a page-session `Set`. It disappears on
   reload and cannot detect another PDA scanning the same label.
4. Detail responses and SSE reloads have no revision. An older response can
   replace newer shared progress on screen.
5. Group flag/reset are client-side loops over independent per-line requests.
   Another operator can interleave a scan halfway through the group operation.
6. Reset leaves old event rows. Removing one of those events after newer scans
   can subtract quantity from the newer credit.

Manual entry already exists and uses the same aggregate endpoint. It does not
need a separate receiving model.

## Decisions

- **One shared pool per order.** Every operator credits the same existing order
  and part groups. Do not create per-user orders or local drafts.
- **Shared orders have `assignee = NULL`.** Existing assignment visibility is
  unchanged. Part-level ownership and write enforcement are phase 2.
- **Serialize every scan-state mutation on the order row.** A short
  `SELECT … FOR UPDATE` transaction is sufficient at human scanning speed and
  gives scan/correction/finalize one deterministic order.
- **Add a monotonically increasing `scan_revision`.** Destructive/review-based
  operations require the revision the operator reviewed. Additive scans do not
  require an expected revision; the lock supplies their correctness.
- **Every scan/manual commit carries a client request ID.** Reusing an ID with
  the same payload is idempotent; reusing it with another payload is rejected.
- **Deduplicate only serial-bearing raw labels.** No-serial and manual entries
  remain intentionally repeatable.
- **Make group flag/reset single backend transactions.** Remove the PDA's
  per-line loops.
- **Retain removed events as tombstones.** Reset/removal reverses active credit
  without erasing request IDs or making an old retry credit the scan again.
- **One designated operator finalizes after the team stops.** Phase 1 does not
  build presence, per-user done signals or a new closing status. The backend
  still guarantees that no scan can commit after finalization.
- **Unexpected-part intake is out of scope.** A part with no order line keeps
  the existing `no_matching_item` behavior.

## Non-goals / later phases

- Assigning or claiming particular part groups for individual operators.
- Invoice-level ownership or invoice-scoped FIFO matching.
- Active-user presence, chat, per-operator "done" voting or a closing state.
- Offline scan outboxes or multi-day pending-request recovery.
- Adding physical parts that are absent from the receiving order.
- Supplier-specific inference that two different raw labels are the same serial.
- Restoring overwritten batch fields after removing a scan (existing CR-046
  limitation; quantity correction is covered here, batch-history reconstruction
  is not).

## Schema

Add one migration through the normal Drizzle workflow.

### `receiving_orders_cn`

| column | type | meaning |
| --- | --- | --- |
| `scan_revision` | integer NOT NULL DEFAULT 0 | Increment once per successful scan-state mutation |

The revision never decreases. Admin order reset increments it rather than
resetting it, so a delayed response from before reset cannot be accepted by a
later scan session.

### `receiving_cn_scan_events`

Extend the existing table; do not create a second scan-truth table.

| column | type | meaning |
| --- | --- | --- |
| `client_scan_id` | text NULL | Client-generated UUID for one physical scan/manual submission; NULL on legacy rows |
| `request_hash` | text NULL | SHA-256 of a canonical, fixed-field request representation; NULL on legacy rows |
| `serial_no` | text NULL | Trimmed decoded serial; NULL means physical dedup is unavailable |
| `source` | text NOT NULL | `scan` or `manual` |
| `over_qty` | integer NOT NULL DEFAULT 0 | Stored so an idempotent retry returns the original `lastScan.overQty` |
| `removed_at` | timestamp NULL | When this event's credit was reversed |
| `removed_by` | text NULL FK → users(id) | Who reversed/reset the event |

Migration backfill:

- Existing rows have `client_scan_id`, `request_hash`, `serial_no`, removal
  fields NULL and `over_qty = 0`.
- Existing `source` is `manual` when `raw IS NULL`, otherwise `scan`.
- Existing quantities and scan statuses are not recomputed.

Indexes/constraints:

```sql
-- Request idempotency includes tombstones.
CREATE UNIQUE INDEX ... ON receiving_cn_scan_events(order_id, client_scan_id)
  WHERE client_scan_id IS NOT NULL;

-- Only an ACTIVE raw label with a decoded serial is physically deduplicated.
CREATE UNIQUE INDEX ... ON receiving_cn_scan_events(order_id, raw)
  WHERE raw IS NOT NULL AND serial_no IS NOT NULL AND removed_at IS NULL;
```

The existing order index remains. Detail history queries active events with
`removed_at IS NULL`; tombstones remain available for idempotency and audit.

### Why exact raw + serial, not serial alone

The user's business rule is that a serial-bearing QR identifies one physical
label, while no-serial/manual entries cannot be deduplicated reliably. Phase 1
therefore rejects an **exact trimmed raw value already active on the order only
when that scan decoded a serial**.

Do not copy standard receiving's rule that rejects every duplicate raw value.
Also do not reject different raw strings merely because their parsed serials
match: standard receiving already documents KOA segment-6 serials repeating
across lots. Such supplier-specific serial equivalence is deliberately left for
a later rule if operations need it.

## Shared transaction boundary

Introduce one helper in `src/db/cnScanConcurrency.ts`, reused by the scan and CN
order/admin modules without a circular import:

1. `SELECT … FROM receiving_orders_cn WHERE id = ? FOR UPDATE`.
2. Missing order → 404 `receiving_cn_scan_task_not_found`.
3. Recheck status after lock acquisition; non-`scanning` → 409
   `order_not_scanning`.
4. Read match candidates, flags, events and quantities only after this lock.
5. On a successful state change, execute exactly one:

   ```sql
   UPDATE receiving_orders_cn
   SET scan_revision = scan_revision + 1, last_update_date = ?
   WHERE id = ?;
   ```

6. Return the new revision and use it in the mutation response/SSE payload.

Validation failures, idempotent replays, duplicate rejection and stale-revision
rejections do not increment the revision.

The lock serializes mutations for one order only. Different receiving orders
remain concurrent. No in-process mutex is used; multiple backend processes and
multiple PDAs must get the same guarantee from PostgreSQL.

### Revision checks

`expectedRevision` is required for:

- group flag;
- group reset;
- individual event removal;
- finalize.

After acquiring the order lock, compare it with `scan_revision`. A mismatch is
409 `scan_state_changed`; no other write occurs. The PDA reloads and asks the
operator to review the current state again.

`scan-aggregate` deliberately has no `expectedRevision`: rejecting every scan
because another operator legitimately credited another part would create
unnecessary collisions. Matching and remaining capacity are recalculated after
the lock instead.

## Aggregate scan endpoint

Extend the existing route:

```http
POST /receiving-cn/scan-tasks/:id/scan-aggregate
```

```jsonc
{
  "clientScanId": "uuid",
  "source": "scan",              // or "manual"
  "itemId": "…",                 // existing identity alternatives
  "wclItemNo": "…",
  "partNo": "…",
  "qty": 100,
  "dateCode": "2650",
  "lotCode": "L1",
  "coo": "JP",
  "cow": "TW",
  "serialNo": "SERIAL-1",         // optional
  "raw": "full original label"   // normal scans; manual entries omit it
}
```

The response remains full `CnScanTaskDetail` plus `lastScan`:

```jsonc
{
  "order": { "id": "…", "status": "scanning", "scanRevision": 42 },
  "items": [],
  "scanEvents": [],
  "lastScan": { "overQty": 0, "eventId": "…", "clientScanId": "uuid" }
}
```

### Transaction order

1. Validate the request shape and canonicalize a fixed-field payload for
   `request_hash`.
2. Acquire the order lock and recheck `scanning`.
3. Look up `client_scan_id` within the order, including tombstones:
   - Same ID + same hash + active event → return the latest detail with the
     event's stored `overQty`; do not credit, insert, audit, emit or increment.
   - Same ID + different hash → 409 `scan_request_conflict`.
   - Same ID + removed event → 409 `scan_request_removed`; an old retry must
     not recreate a deliberately removed scan.
4. If both `raw` and `serialNo` are present, check for an active event with the
   same `(order_id, raw)`:
   - Found → 409 `label_already_scanned`, even if the matching part has since
     become resolved.
   - Otherwise continue. The partial unique index is the final database guard.
5. Load all order lines and run the existing part-only normalized matcher and
   `po_no, po_line, id` FIFO credit. No batch-field filtering is introduced.
6. Write line credits, per-line audit rows and one active scan event containing
   request ID/hash, source, serial, raw, takes, actor, time and `over_qty`.
7. Increment `scan_revision` once for the whole scan, regardless of how many
   lines were credited.
8. Emit the existing SSE type with the new revision. Commit before reading the
   response detail.

All existing quantity behavior remains: partial lines stay open, exact credit
becomes `ok`, excess becomes `warning/qty_mismatch`, and scanned batch fields
overwrite the credited lines.

When no open line matches, distinguish the shared-pool cases:

- No order line matches the part at all → existing 404 `no_matching_item`.
- The part exists but every matching line is resolved/flagged → 409
  `no_open_matching_item`. The PDA asks the operator to review the latest group
  state instead of describing a completed part as an unknown label.

## Manual entry and request IDs

Both `ManualEntryModal` modes continue calling `scan-aggregate`:

- Box-count mode submits one request with total quantity.
- Per-box mode submits one request per physical box.
- Every deliberately new box gets a new request ID, even when all entered
  fields are identical.
- `source = manual`; current manual/per-box flows omit raw and serial, so they
  are repeat-allowed. Adding a serial field to the modal is not required in
  phase 1.

Add a small Chrome-101-compatible request-ID helper. It may use
`crypto.randomUUID()` when available, with a `crypto.getRandomValues()` UUID
fallback for insecure/older WebView contexts; do not assume the production
HTTPS-only API exists on every LAN development session.

A request ID belongs to one intended commit until its outcome is known:

- On definite server rejection, the operator may correct the fields and submit
  a new ID.
- On an uncertain network/timeout failure, unreadable success response or 5xx,
  retain the payload + ID and offer **Retry**. Retry uses exactly the same ID
  and body. The server may have committed before a response-construction
  failure, so 5xx is not a definite rejection. Only a confirmed
  domain/validation rejection clears the pending request.
- A refresh first reconciles against returned `scanEvents.clientScanId`; an
  active matching event means the original commit succeeded.
- Starting another scan while an uncertain request is unresolved is blocked
  until retry/reconciliation or an explicit discard after refresh.

This is request idempotency, not a claim that no-serial physical duplicates can
be detected.

## Atomic group corrections

Replace the PDA's per-line flag/reset loops with order-level group operations.
The client sends the line IDs from the displayed group, avoiding a second
frontend/backend interpretation of the display group key.

### Flag group

```http
POST /receiving-cn/scan-tasks/:id/scan-groups/flag
```

```jsonc
{
  "itemIds": ["line-1", "line-2"],
  "expectedRevision": 41,
  "reason": "short_ship",
  "qty": 20,
  "note": "…",
  "wrongPartNo": "…",
  "mismatchText": "…"
}
```

In one locked transaction:

- Validate that `itemIds` is non-empty, unique and every line belongs to the
  order; otherwise 400/404 using the existing conventions.
- Check `expectedRevision` before applying any line.
- Preserve the current UI's rules: only open lines are flagged, shortfall is
  distributed FIFO, over-ship quantity keeps its existing per-line meaning, and
  all reason-specific validation is unchanged. Prevalidate every open line and
  the complete distribution before the first write; an entirely resolved group
  returns 409 `no_open_matching_item`.
- Return the full refreshed detail, not one updated item.
- Increment revision once and write audit metadata containing the group line
  IDs and actor.

### Reset group

```http
POST /receiving-cn/scan-tasks/:id/scan-groups/reset
{ "itemIds": ["line-1", "line-2"], "expectedRevision": 41 }
```

In one locked transaction:

1. Check the revision and load the group lines plus all active order events.
2. Select every active event whose `takes` intersect the group. A scan event is
   atomic: reverse **all** of its takes, including any take on another line the
   aggregate matcher credited.
3. Subtract those takes and re-derive each affected line using the existing
   credit rule.
4. Clear the selected group's remaining scan/flag/mismatch state, including
   `mismatch_text`. This also handles legacy credit that has no event rows.
5. Mark all selected events removed with `removed_at/removed_by`; do not delete
   them. Their request IDs remain reserved, while serial raw labels become
   available for a genuinely new rescan.
6. Return full detail, audit the removed event IDs and increment once. A group
   with neither touched lines nor intersecting active events is a no-op and
   keeps its existing revision.

After reset, removing an old event cannot consume newer credit: it is already
a tombstone and returns 409 `scan_event_already_removed` (or the same stale
revision rejection when the supplied revision predates reset).

The old per-item flag/reset PDA routes are removed together with their only
caller. Admin mismatch confirm/cancel endpoints are separate and unchanged.

### Remove one event

Keep the existing URL but require a body:

```http
POST /receiving-cn/scan-tasks/:id/scan-events/:eventId/remove
{ "expectedRevision": 41 }
```

Under the order lock and revision check:

- An active event is reversed once and marked removed; all its FIFO takes are
  subtracted atomically.
- A tombstone → 409 `scan_event_already_removed`; no second subtraction.
- An unknown/foreign event → existing 404.
- Active serial dedup is released for that raw label, but the client request ID
  remains reserved.
- Quantity/status recomputation is unchanged. Batch fields are not restored;
  the response/history makes the remaining physical scans visible so an
  operator can correct batch data by rescanning if necessary.

## Finalize, admin reset and admin edits

### Finalize

Extend the body:

```jsonc
{ "expectedRevision": 41, "unresolvedAs": "short_ship" }
```

Move the status check inside the locked transaction. The sequence is lock →
status/revision check → unresolved/partial-flag processing → received quantity
→ `in_hand` → put-away task → audit/SSE.

Outcomes at the concurrency boundary:

- Scan wins first: scan commits revision N+1; a finalize reviewed at N returns
  `scan_state_changed` and must be reviewed again.
- Finalize wins first: order becomes `in_hand`; the scan waits and then returns
  `order_not_scanning`. No event or quantity can commit after closure.
- Two finalizers: one succeeds; the other gets `order_not_scanning` or a stale
  revision. The existing unique put-away task index remains a second guard.

The unresolved-item and BUG-044 top-up rules are unchanged. Successful finalize
increments revision once and adds `revision`, `completedBy` (username) and
`completedByName` to `receiving_cn.completed` data.

The designated-finalizer rule is operational, not a new permission: phase 1
adds no owner column and does not attempt to predict that another operator is
about to scan. The confirmation copy explicitly says to confirm that all
operators have finished.

### Admin order reset

`resetCnOrder` must locate the order and then acquire the same order row lock
inside its transaction, rechecking status after the lock. It increments rather
than resets `scan_revision`.

Reset marks any remaining active events removed instead of deleting them, then
clears all line scan/mismatch state (including `mismatch_text`) and removes the
pending put-away task as today. This prevents an old delayed request from being
replayed into a later scan session. Reset SSE includes the new revision and
`reset: true`; an open PDA shows "reset by admin" and returns to the scan queue.

### Admin item edits

An active shared scan must not have its part groups or expected capacity changed
underneath operators:

- Locate the parent order and take the same row lock for every admin CN item
  PATCH.
- While the order is `scanning`, reject structural edits to `partNo`,
  `wclItemNo`, `lineQty`, `poNo` and `poLine` with 409
  `order_scanning_edit_locked`. PO fields participate in FIFO ordering, so they
  are structural too. The admin can reset the order before making those
  corrections.
- Non-structural edits remain available, increment `scan_revision`, and emit
  the existing update SSE so PDAs discard stale review dialogs.

Direct upstream/sync rewrites after an order enters `scanning` remain outside
the ownership contract. The backend lock cannot serialize an external writer
that does not take the same lock; upstream must not rewrite the CN scan trio
while physical receiving is active.

## Read model and SSE

`CnScanTaskDetail.order` gains `scanRevision`. `CnScanEvent` gains:

- `clientScanId`;
- `source`;
- `serialNo`;
- `overQty`;
- `scannedByName` (display name, falling back to username/ID in the PDA).

Only active events appear in the normal detail. Removed events remain in the
database and transaction audit trail.

All existing `receiving_cn_scan.item_updated` emissions gain `revision` and
`mutation` (`scan`, `flag`, `reset`, `event_remove`). One mutation may still
emit for several touched lines; the existing 500 ms trailing debounce remains.
`receiving_cn.completed` and admin reset events carry their new revision.

A detail read must be snapshot-consistent. Implement either a read-only
`REPEATABLE READ` transaction for order + invoices + items + events, or retry
the whole read when a revision read immediately before and after the queries
changes. Do not attach revision N to a mixture of N and N+1 items.

## PDA behavior

### Shared detail state

Route all GET responses, scan/manual responses, group corrections and event
removal through one `applyDetail` function:

- Apply a detail with a higher `scanRevision`.
- An equal revision is valid for an idempotent retry or identical refresh.
- Ignore a lower revision.
- Keep the current 500 ms SSE reload and visibility reload; revision filtering
  supplies correctness when responses arrive out of order.
- When a newer revision arrives, close flag/reset/removal/finalize review
  dialogs and ask for re-review. The manual-entry modal stays open because its
  additive commits do not depend on an expected revision.

Capture the revision when flag/reset/removal/finalize opens, not only when its
confirm button is pressed. Reset gains a confirmation dialog like the other
destructive reviews. A newer shared scan therefore cannot silently change the
shortfall, reset credit or finalize quantities being approved.

### Duplicate and completion UX

- Delete the page-local `scannedRaws` set. The server is the only dedup
  authority; local state must not block a valid rescan after removal/reset.
- `label_already_scanned` → existing duplicate-label toast, with the refreshed
  event history available for review.
- `no_open_matching_item` → a distinct "already resolved/flagged" toast and
  refresh.
- `scan_state_changed` → refresh, close the review dialog, and show a "progress
  changed; review again" toast.
- Subscribe to completion/reset events for the current order ID. Another
  operator's completion shows who completed it and navigates to the CN scan
  queue; the finalizer's existing `/put-away` navigation remains. If SSE was
  missed, a detail 404 falls back to "completed or reset" and returns to the
  queue instead of leaving an error screen.

### Scan history

The expanded group history shows:

- quantity and time;
- operator display name;
- scan/manual source;
- serial when present;
- raw and per-line takes as today;
- over-received quantity when non-zero.

This uses the existing per-event actor rather than the line's `scanned_by`,
which is only the latest writer. Any operator may still correct shared work in
phase 1; ownership restrictions belong to phase 2.

## Error vocabulary

| HTTP | code | meaning |
| --- | --- | --- |
| 400 | `invalid_payload` | Invalid quantity, identity, request ID, source, revision or group line IDs |
| 404 | `no_matching_item` | No line for this physical part exists on the order |
| 409 | `no_open_matching_item` | Part exists but has no open matching line |
| 409 | `label_already_scanned` | Active serial-bearing raw label already credited |
| 409 | `scan_request_conflict` | Same client request ID, different payload |
| 409 | `scan_request_removed` | Retry refers to a deliberately reversed request |
| 409 | `scan_state_changed` | Reviewed revision is stale; no write occurred |
| 409 | `scan_event_already_removed` | Event credit was already reversed |
| 409 | `order_not_scanning` | Another operation finalized/reset the order first |
| 409 | `order_scanning_edit_locked` | Admin structural item edit during active scanning |

## Verification

Extend `apps/backend/src/routes/receivingCnScan.test.ts` and the admin order/reset
coverage. Concurrency tests use separate database connections/tokens where
needed and assert both response outcomes and database truth.

### Locking and revisions

1. Ten simultaneous quantity-10 scans against one quantity-100 line produce
   exactly 100, ten active events and ten revision increments — no lost update.
2. Simultaneous partial/over-scans preserve the complete total and existing
   over-scan warning semantics.
3. Parallel scans against different parts of one order both survive.
4. Stale flag/reset/remove/finalize each return `scan_state_changed` with zero
   writes and zero revision increment.
5. Scan-vs-finalize has only the two valid lock outcomes above; there is never
   a new active event on an `in_hand` order.
6. Two finalizers create at most one put-away task and one successful receipt.
7. Admin reset vs scan is serialized; revision remains monotonic across reset.

### Idempotency and serial dedup

8. Same request ID + same payload, sequential and concurrent, credits once and
   returns the stored `overQty`.
9. Same request ID + different payload returns `scan_request_conflict`.
10. Same active raw with a decoded serial on two PDAs returns
    `label_already_scanned` for the second request.
11. Same raw without serial, manual box-count repeats and manual per-box repeats
    with different request IDs are all accepted.
12. Different raw labels with the same parsed serial remain accepted (KOA
    cross-lot safeguard).
13. Removing/resetting a serial scan permits a new request ID to rescan it, but
    replaying the removed request ID returns `scan_request_removed`.

### Corrections

14. Group flag applies its complete FIFO distribution in one transaction and
    returns one coherent detail/revision.
15. Group reset handles legacy eventless credit and tombstones all intersecting
    events.
16. Scan A → reset → scan B → attempt to remove A cannot subtract B.
17. Removing the same event twice never subtracts twice.
18. Structural admin edits during scanning fail closed; non-structural edits
    bump revision and notify the PDA.

### PDA/unit and manual checks

19. `applyDetail` accepts newer/equal valid snapshots, rejects older snapshots,
    and closes only review-sensitive dialogs on a newer revision.
20. Request-ID generation works with and without `crypto.randomUUID`; retry
    preserves the ID while a new box creates a new ID.
21. Two PDAs on one unassigned order: concurrent normal scan + manual entry show
    the same eventual totals and actor-attributed history on both.
22. A serial-bearing label scanned on both PDAs credits once; a no-serial label
    may be entered twice intentionally.
23. One operator finalizes while another has the order open: the other PDA sees
    completion and leaves cleanly; a delayed scan cannot write after closure.

Run the backend suite, backend `tsc`, PDA Vitest, `nuxt prepare`, and the manual
two-PDA browser/device check before delivery.

## Documentation and rollout

Update during implementation:

- `docs/backend/api-design.md`, `schema-tables.md` and the SSE section of
  `event-catalog.md`;
- `docs/app-docs/flows/receiving/` and AI registries/code maps where contracts
  or components change;
- older CN scan specs with a link to this phase-1 concurrency/correction model.

Deploy backend and PDA content together. New mutation fields are required so an
old loaded page fails closed rather than continuing unsafe writes; operators
reload to receive the new app. Existing in-flight quantities are preserved, but
legacy events have no serial/request metadata and only new scans receive the
new dedup/idempotency protection.

No flow-config switch is added. Safe shared behavior becomes the normal CN scan
behavior; single-operator use follows the same path.

## Phase 2 foundation

Phase 2 can add a part-group assignee/claim and enforce it inside the same order
lock without replacing this model. Shared revisions, request idempotency,
serial dedup, active-event history and atomic corrections remain unchanged.
