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
   repeated order lines and date codes into an expandable card.
2. The operator ticks whole remaining groups, scans real item QR labels, or
   enters custom manual quantities. These all feed one pending batch.
3. A real QR uses its label quantity and batch fields; missing quantity opens a
   prefilled editor, and explicitly changing quantity converts the entry to
   manual semantics. Blank manual date means FIFO; a supplied date restricts
   the source.
4. The operator scans the destination shelf, reviews the exact
   item/source/date/lot splits, and confirms once. The backend consumes source
   allocations and/or existing unshelved packages, preserves every lot
   snapshot, credits the destination, and writes both ledgers atomically.
5. When every item is fully picked and promises are covered, the same batch
   finishes the order automatically. Otherwise the operator can build another
   batch immediately.

Checkbox whole-remainder selection is the trusted path and needs no source
scan. QR/manual entries that consume new shelf stock retain the configured
`pickingShelfScan` source verification. Source and destination shelf fields
are deliberately separate.

Promised quantities are excluded from checkbox selection and cannot be taken
by QR/manual over-selection. Fully promised groups are read-only. Picking
orders can directly consume/adopt eligible transfer supply, but can never
adopt packages already shelved by the direct batch flow.

The original allocation-row picking, package removal, issue reporting, and
explicit Finish remain under **Advanced / exceptions**. Issue-based short-close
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
