# CN workflow failure visibility, fail-fast, and removal

Date: 2026-12-01
Status: implemented 2026-12-02

## Context

A CN PDF upload starts a DocPal OCR workflow and writes a `receiving_cn_workflows` tracking row. When DocPal reports completion, `runReceivingCnSyncOnce` pulls the matching CN order/invoice/item trio from the upstream database (`pullCnOrderFromRemote`, enabled by `REMOTE_CN_DB_URL`). An order that exists locally is parked in `verify` for admin review before the PDA receiving scan.

Previously, a missing remote order only became `failed` after the one-hour retry window. The admin list also rendered every orderless workflow as **Processing**, even after the tracking row had become `failed` or `cancelled`, and there was no way to clear that dead row.

## Decision

### Completed workflow with no remote order fails immediately

The upstream workflow contract is: **once the DocPal workflow is completed, the matching `wms_receiving_orders_cn` record must exist in the remote database.** Therefore a successful remote query returning no matching order is definitive and marks the workflow `failed` immediately, with an error identifying the batch and the missing remote row.

Only the `not_found` result fails fast:

- `off` (`REMOTE_CN_DB_URL` unset): the remote check cannot run, so retain the existing retry and `RECEIVING_CN_FINALIZE_MAX_AGE_SEC` fallback.
- `error`: a connection/query failure may be transient, so retain the same retry fallback.
- A locally existing order (pulled, Excel-created, or upstream-synced) still wins and parks the workflow in `verify`.

### Terminal uploads are visible and removable

The admin CN order list's pending section exposes the workflow `id`, real status, and error. `workflow_running` continues to display as **Processing**; `failed` displays a red **Failed** chip and its error; `cancelled` displays **Cancelled**.

A **Remove** action is available only for `failed` and `cancelled` rows. It deletes only the tracking row after a confirmation dialog. It cannot remove running, verify, or completed workflows, and it does not touch receiving orders or stock.

Deletion writes a `transaction_logs` audit row (`entityType = receiving_cn_workflow`, `fromState = failed|cancelled`, `toState = deleted`, metadata containing batch number, invoice number, and error), so the context survives the removal. It emits the existing `receiving_cn.updated` event on `/admin/receiving-cn` with `{workflowId, deleted: true, actorId}` so other viewers refresh.

Only genuinely processing rows keep the list's ten-second polling active; terminal rows remain visible without polling until removed.

## API

`DELETE /admin/receiving-cn/workflows/:id`

- 200 `{id}` — terminal tracking row removed.
- 404 `receiving_cn_workflow_not_found` — unknown id.
- 409 `workflow_not_removable` — status is not `failed` or `cancelled`.

The actor comes from the admin JWT. The route remains behind the `receiving-cn` flow-step config gate.

## Tests

- Cron: a completed workflow with an empty scratch remote schema fails immediately with the new error.
- Route: delete returns 404 for an unknown id and 409 for a running workflow; failed and cancelled rows delete successfully; the failed deletion leaves its audit row and does not affect other workflows.
- Existing cron fallback coverage remains unchanged when the remote pull is off.
