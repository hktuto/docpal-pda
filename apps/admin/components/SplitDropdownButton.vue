<script setup lang="ts">
// Split-dropdown button (same pattern as DataTable's column menu): the
// button itself opens a small menu of choices. Used for the picking-list
// 下載揀貨清單 / 列印 buttons' 分行/同行 date-code layout pick (CR-080
// follow-up) — the layout is chosen at click time, per action.
const props = defineProps<{
  label: string;
  items: { value: string; label: string }[];
  disabled?: boolean;
}>();

const emit = defineEmits<{ select: [value: string] }>();

const open = ref(false);
const rootRef = ref<HTMLElement | null>(null);

function onDocumentClick(event: MouseEvent) {
  if (rootRef.value && !rootRef.value.contains(event.target as Node)) open.value = false;
}
watch(open, (isOpen) => {
  if (isOpen) document.addEventListener("click", onDocumentClick);
  else document.removeEventListener("click", onDocumentClick);
});
onBeforeUnmount(() => document.removeEventListener("click", onDocumentClick));

function pick(value: string) {
  open.value = false;
  emit("select", value);
}
</script>

<template>
  <div ref="rootRef" class="split-dl">
    <button type="button" class="btn" :disabled="disabled" @click="open = !open">
      {{ props.label }} ▾
    </button>
    <div v-if="open" class="split-dl__menu">
      <button
        v-for="item in items"
        :key="item.value"
        type="button"
        class="split-dl__item"
        @click="pick(item.value)"
      >
        {{ item.label }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.split-dl {
  position: relative;
}
.split-dl__menu {
  background: #fff;
  border: 1px solid var(--border, #d7dee5);
  border-radius: var(--radius, 0.375rem);
  box-shadow: 0 6px 18px #0f172024;
  min-width: 13.75rem;
  padding: 0.375rem;
  position: absolute;
  right: 0;
  top: calc(100% + 0.25rem);
  z-index: 30;
}
.split-dl__item {
  background: #fff;
  border: none;
  border-radius: 0.25rem;
  color: #52606d;
  cursor: pointer;
  display: block;
  font-size: 0.8125rem;
  padding: 0.375rem 0.625rem;
  text-align: left;
  white-space: nowrap;
  width: 100%;
}
.split-dl__item:hover {
  background: var(--brand-teal-soft, #ecf6f4);
  color: var(--brand-teal-dark, #0b5cab);
}
</style>
