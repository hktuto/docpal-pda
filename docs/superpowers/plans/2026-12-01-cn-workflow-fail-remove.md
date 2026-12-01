# CN workflow failure visibility and removal — implementation plan

Spec: `docs/superpowers/specs/2026-12-01-cn-workflow-fail-remove-design.md`

1. In `src/jobs/receivingCnSync.ts`, fail a completed workflow immediately when the remote pull returns `not_found`; preserve the existing retry window for `off` and `error`.
2. Expose the workflow id/status/error in `listCnOrders` pending rows and add the terminal-only `deleteCnWorkflow` domain plus `DELETE /admin/receiving-cn/workflows/:id`.
3. Render failed/cancelled pending states and their error in the admin CN list, add confirmed removal, stop polling terminal-only lists, and subscribe to `receiving_cn.updated`.
4. Add cron fail-fast and delete-route tests; verify the backend typecheck and document the API/event/UAT changes.

Delivered 2026-12-02. The new tests pass. The CN admin route file still has eight pre-existing failures caused by stale CN-numbering assertions; the same eight fail without this change.
