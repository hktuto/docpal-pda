import type { LabelingOrderRow } from "~/services/types";

/**
 * Label-check queue list state (檢查, spec
 * docs/superpowers/specs/2026-12-01-label-check-step-design.md): search +
 * 50-row load-more paging over GET /label-check-orders, mirroring
 * useLabelingOrders — the standalone pairing-check queue for orders with
 * printed inner labels after 貼標 confirm (label-check step on).
 */
export function useLabelCheckOrders() {
  const warehouse = useWarehouse();
  const errorMessage = useErrorMessage();

  const search = ref("");
  const rows = ref<LabelingOrderRow[]>([]);
  const total = ref(0);
  const loading = ref(true);
  const loadError = ref<string | null>(null);

  const PAGE_SIZE = 50;
  const hasMore = computed(() => rows.value.length < total.value);

  function listQuery(limit: number, offset: number) {
    const term = search.value.trim();
    return { search: term || undefined, limit, offset };
  }

  async function load(reset: boolean) {
    loading.value = true;
    loadError.value = null;
    try {
      const page = await warehouse.getLabelCheckOrders(
        listQuery(PAGE_SIZE, reset ? 0 : rows.value.length)
      );
      rows.value = reset ? page.rows : [...rows.value, ...page.rows];
      total.value = page.total;
    } catch (e) {
      loadError.value = errorMessage(e);
      if (reset) {
        rows.value = [];
        total.value = 0;
      }
    } finally {
      loading.value = false;
    }
  }

  async function refresh() {
    loading.value = true;
    loadError.value = null;
    try {
      const page = await warehouse.getLabelCheckOrders(
        listQuery(Math.max(rows.value.length, PAGE_SIZE), 0)
      );
      rows.value = page.rows;
      total.value = page.total;
    } catch (e) {
      loadError.value = errorMessage(e);
    } finally {
      loading.value = false;
    }
  }

  return { search, rows, total, loading, loadError, hasMore, load, refresh };
}
