<script setup lang="ts">
// One allocated qty row promised against an internal transfer item (purple
// dot) — the stock is physically still on the transfer until its finish
// materializes the lots. Same contract as ReceivingAllocationRow: source
// description in the default slot, detail in the "tooltip" slot, remove (x)
// always rendered (the parent decides via `removing`).
defineProps<{
  qty: number;
  removing: boolean;
  removeTitle: string;
}>();

const emit = defineEmits<{ remove: [] }>();
</script>

<template>
  <div class="alloc-row">
    <AllocationsTooltip>
      <AllocationsDot source="transfer" />
      <span><slot /> x {{ formatCompactQty(qty) }}</span>
      <template v-if="$slots.tooltip" #popup>
        <slot name="tooltip" />
      </template>
    </AllocationsTooltip>
    <button
      class="icon-btn alloc-remove"
      :disabled="removing"
      :title="removeTitle"
      @click.stop="emit('remove')"
    >
      {{ removing ? "…" : "✕" }}
    </button>
  </div>
</template>
