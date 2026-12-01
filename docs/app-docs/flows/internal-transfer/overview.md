# Internal Transfer Overview

Internal transfer orders are upstream-synced stock moves **within** this
warehouse — from one `(org, sub_inventory)` partition to another. They never
ship. (Distinct from *transfer picking* — normal picking orders shipping
another warehouse's stock.)

## When to use it

Admin console, **Internal Transfers** (nav gated by the `internal-transfer`
flow step). Use it when a synced transfer order arrives and an admin must
decide how it gets its stock. Operators then use the PDA **Internal Transfer**
queue to move the reserved stock.

## Concept

An internal transfer is both a **demand** and a **supply**:

- **Demand:** the admin presses per-order **Re-allocate** and the engine
  reserves shelved stock / in-hand receiving stock restricted to the order's
  `from_` partition (shelf lots FIFO, then dock FIFO; manual pins survive).
  Manual add/remove per item is available through the availability dialog.
- **Supply:** a confirmed transfer item can be allocated to one or more picking
  orders through `allocations.internal_transfer_item_id`. These per-item
  promises determine which quantities must feed picking instead of being
  shelved. Fully promised items create no put-away remainder.

## PDA flow

The normal PDA flow is one continuous **grouped pick-and-shelve batch**, not
separate pick-all / finish / put-away screens:

1. Items are grouped by WCL item identity (part number fallback), collapsing
   repeated order lines into an expandable card with one **Split quantity**
   action per date code. Existing unshelved packages contribute date rows too.
2. The operator ticks whole remaining groups, scans real item QR labels, or uses
   a date row's Split action to enter the quantity for the current destination.
3. A real QR uses its label quantity and batch fields; missing quantity opens a
   prefilled editor, and explicitly changing quantity converts the entry to
   manual semantics. Split fixes the selected item/date; an unspecified-date row
   retains FIFO behavior.
4. The backend automatically resolves eligible allocated sources for checkbox,
   QR, and manual entries. No source-shelf scan is needed in the normal flow.
5. The operator scans the destination shelf, reviews the exact
   item/source/date/lot splits, and confirms once. The backend consumes source
   allocations and/or existing unshelved packages, preserves every lot
   snapshot, credits the destination, and writes both ledgers atomically.
6. When every item is fully picked and promises are covered, the same batch
   finishes the order automatically. Otherwise the operator can immediately
   split another quantity to another destination shelf.

Raw source quantities are not exact per-date availability after promises. The
aggregate shelfable limit catches obvious over-entry; preview authoritatively
rejects an insufficient compatible date/batch quantity without clamping.

Promised quantities are excluded from checkbox selection and cannot be taken
by QR/manual over-selection. Fully promised groups are read-only. Picking
orders can directly consume/adopt eligible transfer supply, but can never
adopt packages already shelved by the direct batch flow.

There is no **Advanced / exceptions** section on the PDA detail. Legacy
allocation-pick, package-removal, issue-reporting, and explicit-Finish endpoints
remain server-side for compatibility, but their operator controls are removed.
Existing issue data is shown only as a read-only banner; issue-based short-close
is never triggered automatically by a batch.

## Retry and task behavior

Each batch has a durable commit receipt. If the HTTP response is lost after a
successful commit, retrying the identical batch returns its original result
without moving stock twice. A reviewed plan that becomes stale is rejected
without writes.

Finished orders with actual unshelved, undiverted packages retain one put-away
task; the final remainder completes it. Direct shelving of everything creates
no empty task.

Authoritative design:
`docs/superpowers/specs/2026-12-01-internal-transfer-pda-batch-shelving-design.md`.
