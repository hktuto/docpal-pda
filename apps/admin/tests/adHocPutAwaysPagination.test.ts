// usePaginationReload — shared admin list-page pagination wiring (receiving,
// picking-orders, receiving-cn, ad-hoc put-aways). Regression: the
// /ad-hoc-put-aways page mutated `pagination` on Pager clicks without any
// watcher, so "next page" changed the local page number but never refetched
// (owner report 2026-12-18). The watcher must be the single reload trigger:
// a pageIndex reset (filter change) fires the watcher exactly once, never a
// double fetch.
import { describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";
import { usePaginationReload } from "~/composables/usePaginationReload";
import { useAdminTable } from "~/composables/useAdminTable";

describe("usePaginationReload", () => {
  it("refetches when the page index changes (Pager next/prev)", async () => {
    const pagination = ref({ pageIndex: 0, pageSize: 20 });
    const load = vi.fn();
    usePaginationReload(pagination, load);
    pagination.value = { ...pagination.value, pageIndex: 1 };
    await nextTick();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("refetches when the page size changes", async () => {
    const pagination = ref({ pageIndex: 0, pageSize: 20 });
    const load = vi.fn();
    usePaginationReload(pagination, load);
    pagination.value = { pageIndex: 0, pageSize: 50 };
    await nextTick();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("resetPageAndLoad resets to page 1 with a single reload (no double fetch)", async () => {
    const pagination = ref({ pageIndex: 2, pageSize: 20 });
    const load = vi.fn();
    const { resetPageAndLoad } = usePaginationReload(pagination, load);
    resetPageAndLoad();
    await nextTick();
    expect(pagination.value.pageIndex).toBe(0);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("resetPageAndLoad loads directly when already on page 1", async () => {
    const pagination = ref({ pageIndex: 0, pageSize: 20 });
    const load = vi.fn();
    const { resetPageAndLoad } = usePaginationReload(pagination, load);
    resetPageAndLoad();
    await nextTick();
    expect(pagination.value.pageIndex).toBe(0);
    expect(load).toHaveBeenCalledTimes(1);
  });
});

// Regression (owner report 2026-12-18): after the pagination-watcher fix,
// "next page" bounced straight back to page 1. Root cause: the ad-hoc page
// ran useAdminTable in client mode (no `server: { total }`), whose
// autoResetPageIndex resets pageIndex whenever the loaded rows change — so
// every server refetch reset the page, and the watcher then refetched page 1.
describe("useAdminTable server mode (page must survive a refetch)", () => {
  const columns = [{ key: "id", label: "id" }];

  it("server mode keeps the page across a rows refetch", async () => {
    const rows = ref<any[]>([]);
    const total = ref(45);
    const { pagination } = useAdminTable<any>({
      tableId: "ad-hoc-server-keep-page",
      columns,
      rows,
      server: { total },
      getRowId: (r) => r.id,
    });
    const load = vi.fn();
    const { resetPageAndLoad } = usePaginationReload(pagination, load);

    // User clicks "next page" (Pager mutates the pagination state).
    pagination.value = { ...pagination.value, pageIndex: 1 };
    await nextTick();
    expect(load).toHaveBeenCalledTimes(1);

    // Server returns the page-2 rows — the page must NOT bounce back to 1.
    rows.value = [{ id: "page2-row" }];
    await nextTick();
    expect(pagination.value.pageIndex).toBe(1);
    expect(load).toHaveBeenCalledTimes(1); // no second (page-1) fetch
  });

  it("client mode autoResetPageIndex reproduces the old bounce (documents the bug)", async () => {
    const rows = ref<any[]>([]);
    const { pagination, table } = useAdminTable<any>({
      tableId: "ad-hoc-client-bounce",
      columns,
      rows,
      getRowId: (r) => r.id,
    });
    const load = vi.fn();
    usePaginationReload(pagination, load);

    // User clicks "next page".
    pagination.value = { ...pagination.value, pageIndex: 1 };
    await nextTick();
    expect(pagination.value.pageIndex).toBe(1);

    // Server refetch completes — a full page of fresh rows replaces the old
    // ones. The reset is deferred to the row-model recompute (the render in
    // the real UI), so settle over two recompute rounds.
    const fullPage = Array.from({ length: 20 }, (_, i) => ({ id: `r${i}` }));
    rows.value = fullPage;
    table.getRowModel();
    await nextTick();
    rows.value = fullPage.map((r) => ({ ...r, id: `${r.id}-2` }));
    table.getRowModel();
    await nextTick();

    // Client mode resets pageIndex to 1 when the data changes — the exact
    // bounce the owner saw after the first fix.
    expect(pagination.value.pageIndex).toBe(0);
  });
});
