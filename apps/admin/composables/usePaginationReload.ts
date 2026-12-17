import { watch, type Ref } from "vue";

/**
 * Wire a list page's pagination state to its load function (shared pattern of
 * the admin list pages — receiving, picking-orders, receiving-cn, ad-hoc
 * put-aways): every pageIndex/pageSize change refetches via the pagination
 * watcher, because the Pager buttons only mutate the state — the "next page"
 * click must trigger the query by itself (BUG: the ad-hoc put-aways page
 * mutated `pagination` without any watcher, so paging never refetched).
 *
 * `resetPageAndLoad` is for filter changes: when not already on page 1 it
 * resets pageIndex to 0 and lets the watcher perform the (single) reload;
 * already on page 1 there is nothing to reset, so it loads directly.
 */
export function usePaginationReload(
  pagination: Ref<{ pageIndex: number; pageSize: number }>,
  load: () => void | Promise<void>
) {
  watch(pagination, () => {
    void load();
  });

  function resetPageAndLoad() {
    if (pagination.value.pageIndex !== 0) {
      // The pagination watcher above performs the reload.
      pagination.value = { ...pagination.value, pageIndex: 0 };
    } else {
      void load();
    }
  }

  return { resetPageAndLoad };
}
