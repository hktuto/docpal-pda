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
