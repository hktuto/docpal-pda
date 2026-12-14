<script setup lang="ts">
// One archived (removed / shrunk-away) allocation row from the allocation
// history archive (2026-12-13, plan A). Visually muted and clearly distinct
// from the live allocation rows: source text from the denormalized snapshot,
// the archive reason in human words + the archived-at time. Read-only —
// history rows have no actions.
import type { PickingItemRow } from "~/utils/flowApi";

type Archived = NonNullable<PickingItemRow["archivedAllocations"]>[number];

const props = defineProps<{ a: Archived }>();

const { t, te } = useI18n();
// History stores canonical YYWW — convert to the display format for reading
// (warehouse-wide format; the archived snapshot carries no brand).
const { formatLabel } = useDateCodeDisplay();

const reasonKey = computed(() =>
  `admin.pages.pickingOrders.allocReason.${props.a.reason.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())}`
);
const reasonText = computed(() => (te(reasonKey.value) ? t(reasonKey.value) : props.a.reason));

const source = computed<"stock" | "receiving" | "transfer">(() =>
  props.a.inventoryLotId ? "stock" : props.a.internalTransferItemId ? "transfer" : "receiving"
);

const sourceText = computed(() => {
  const dc = props.a.dateCode ? formatLabel({ dateCode: props.a.dateCode }, null) : "";
  if (source.value === "stock")
    return t("admin.pages.pickingOrders.allocLot", { shelf: props.a.shelfCode ?? "", box: "", dc: dc || "—" });
  if (source.value === "transfer") return t("admin.pages.pickingOrders.availabilityTransfer");
  return t("admin.pages.pickingOrders.allocReceivingOrder");
});
</script>

<template>
  <div class="alloc-archived">
    <AllocationsDot :source="source" />
    <span>{{ sourceText }}<template v-if="a.lotCode"> · {{ a.lotCode }}</template> x {{ formatCompactQty(a.qty) }}</span>
    <span class="muted archived-reason">{{ reasonText }} · {{ formatDateTime(a.archivedAt) }}</span>
  </div>
</template>

<style scoped>
.alloc-archived {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  color: var(--muted);
  font-size: 0.92em;
}
.archived-reason {
  font-size: 0.88em;
}
</style>
