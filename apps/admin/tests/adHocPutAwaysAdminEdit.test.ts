// Admin ad-hoc put-away maintenance (owner request 2026-12-23):
//   • buildAdHocPutAwayQuery — the list/export query builder, including the
//     server-side ?q= keyword search;
//   • buildItemEditFields — the per-item edit payload builder (only changed
//     fields, qty validation, empty string = clear);
//   • the list page's search wiring: debounced keyword changes reset to
//     page 1 and trigger exactly ONE reload through the shared pagination
//     watcher (server mode must keep the page on Pager clicks — same
//     regression family as adHocPutAwaysPagination.test.ts).
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { nextTick, ref } from "vue";
import {
  buildAdHocPutAwayQuery,
  buildItemEditFields,
} from "~/utils/adhocPutAwayAdmin";
import { usePaginationReload } from "~/composables/usePaginationReload";
import { useAdminTable } from "~/composables/useAdminTable";

describe("buildAdHocPutAwayQuery", () => {
  it("always carries page/pageSize and includes q when set", () => {
    const qs = buildAdHocPutAwayQuery({ page: 2, pageSize: 50, q: " A04 " });
    expect(qs.get("page")).toBe("2");
    expect(qs.get("pageSize")).toBe("50");
    expect(qs.get("q")).toBe("A04");
  });

  it("omits empty filters", () => {
    const qs = buildAdHocPutAwayQuery({ page: 1, pageSize: 20 });
    expect(qs.get("q")).toBeNull();
    expect(qs.get("supplierCode")).toBeNull();
    expect(qs.get("shelfCode")).toBeNull();
  });

  it("keeps the keyword on the export path too (export matches the list)", () => {
    const qs = buildAdHocPutAwayQuery({ page: 1, pageSize: 1, shelfCode: "A0405", q: "KOA/R-1K" });
    qs.delete("page");
    qs.delete("pageSize");
    expect(qs.toString()).toContain("shelfCode=A0405");
    expect(qs.toString()).toContain("q=KOA%2FR-1K");
  });
});

describe("buildItemEditFields", () => {
  const current = { qty: 10, dateCode: "0226", lotCode: "LOT-1", coo: "JP", cow: null };

  it("sends only the changed fields; empty string clears to null", () => {
    const out = buildItemEditFields(current, {
      qty: "7",
      dateCode: "0226",
      lotCode: "",
      coo: "JP",
      cow: "CN",
    });
    expect(out.error).toBeNull();
    expect(out.changedFields.sort()).toEqual(["cow", "lotCode", "qty"].sort());
    expect(out.fields).toEqual({ qty: 7, lotCode: null, cow: "CN" });
  });

  it("rejects an invalid qty", () => {
    const out = buildItemEditFields(current, { qty: "0", dateCode: "0226", lotCode: "LOT-1", coo: "JP", cow: "" });
    expect(out.error).toBe("qty_invalid");
  });

  it("flags no_changes when nothing differs", () => {
    const out = buildItemEditFields(current, { qty: "10", dateCode: "0226", lotCode: "LOT-1", coo: "JP", cow: "" });
    expect(out.error).toBe("no_changes");
    expect(out.changedFields).toEqual([]);
  });
});

// The list page wires the search input through usePaginationReload (debounce
// → reset to page 1 → the pagination watcher performs exactly one reload).
// Replicated here against the real composables with fake timers.
describe("list search wiring (server mode)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function wirePage() {
    const rows = ref<any[]>([]);
    const total = ref(0);
    const { table, pagination } = useAdminTable<any>({
      tableId: "adhoc-search-wiring",
      columns: [{ key: "id", label: "id" }],
      rows,
      server: { total },
      getRowId: (r: any) => r.id,
    });
    const load = vi.fn();
    const { resetPageAndLoad } = usePaginationReload(pagination, load);
    const keyword = ref("");

    let timer: ReturnType<typeof setTimeout> | null = null;
    const onKeywordInput = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => resetPageAndLoad(), 300);
    };

    return { table, pagination, rows, load, keyword, onKeywordInput, settle: async () => { await nextTick(); } };
  }

  it("a debounced keyword change resets to page 1 with a single reload", async () => {
    const page = wirePage();
    // The user is on page 3.
    page.pagination.value = { ...page.pagination.value, pageIndex: 2 };
    await page.settle();
    page.load.mockClear();

    page.keyword.value = "A04";
    page.onKeywordInput();
    await vi.advanceTimersByTimeAsync(300);
    await page.settle();

    expect(page.pagination.value.pageIndex).toBe(0);
    expect(page.load).toHaveBeenCalledTimes(1);

    // Typing more within the debounce window → still one reload, still page 1.
    page.pagination.value = { ...page.pagination.value, pageIndex: 4 };
    await page.settle();
    page.load.mockClear();
    page.keyword.value = "A0405";
    page.onKeywordInput();
    await vi.advanceTimersByTimeAsync(100);
    page.keyword.value = "A0405 KOA";
    page.onKeywordInput();
    await vi.advanceTimersByTimeAsync(300);
    await page.settle();
    expect(page.load).toHaveBeenCalledTimes(1);
    expect(page.pagination.value.pageIndex).toBe(0);
  });

  it("server mode keeps the page across a refetch (regression guard)", async () => {
    const page = wirePage();
    page.pagination.value = { ...page.pagination.value, pageIndex: 1 };
    await page.settle();
    expect(page.load).toHaveBeenCalledTimes(1);
    page.rows.value = [{ id: "page2-row" }];
    await page.settle();
    expect(page.pagination.value.pageIndex).toBe(1);
    expect(page.load).toHaveBeenCalledTimes(1);
  });
});
