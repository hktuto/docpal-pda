<script setup lang="ts">
export interface SearchableSelectOption {
  value: string;
  label: string;
}

const props = withDefaults(
  defineProps<{
    options: SearchableSelectOption[];
    allLabel: string;
    ariaLabel?: string;
    multiple?: boolean;
    disabled?: boolean;
    /** Allow committing a typed value that matches no option (free entry).
     *  Emits `query` while typing so the parent can search server-side. */
    freeText?: boolean;
  }>(),
  { multiple: false, disabled: false, freeText: false }
);
const model = defineModel<string>({ default: "" });
const emit = defineEmits<{ (e: "query", q: string): void }>();

const open = ref(false);
const query = ref("");
const rootRef = ref<HTMLElement | null>(null);
const searchRef = ref<HTMLInputElement | null>(null);

// Free-entry mode: forward the search-box text so the parent can refresh the
// options list (e.g. debounced GET /parts?search=).
watch(
  () => query.value,
 (q) => {
    if (props.freeText) emit("query", q);
  }
);

/** The typed text as a pickable value, when it matches no existing option. */
const freeMatch = computed(() => {
  if (!props.freeText) return null;
  const q = query.value.trim();
  if (!q) return null;
  if (props.options.some((o) => o.value === q || o.label === q)) return null;
  return q;
});

const isAll = computed(() => model.value === "");
const buttonLabel = computed(() => {
  if (isAll.value) return props.allLabel;
  return props.options.find((o) => o.value === model.value)?.label ?? model.value;
});

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return props.options;
  return props.options.filter(
    (o) => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q)
  );
});

/** Relevance: exact match < prefix < includes (earlier position = closer).
 *  Ties keep the original option order (stable sort on the index). */
function matchScore(o: SearchableSelectOption, q: string): number {
  const lv = o.label.toLowerCase();
  const vv = o.value.toLowerCase();
  if (lv === q || vv === q) return 0;
  if (lv.startsWith(q) || vv.startsWith(q)) return 1;
  const li = lv.indexOf(q);
  const vi = vv.indexOf(q);
  if (li === -1 && vi === -1) return Number.MAX_SAFE_INTEGER;
  const idx = li === -1 ? vi : vi === -1 ? li : Math.min(li, vi);
  return 2 + idx;
}

/** Split a label into plain/highlighted segments around the query. */
function highlightSegments(text: string, q: string): { text: string; hit: boolean }[] {
  const lower = text.toLowerCase();
  if (!q || !lower.includes(q)) return [{ text, hit: false }];
  const segments: { text: string; hit: boolean }[] = [];
  let from = 0;
  for (let idx = lower.indexOf(q); idx !== -1; idx = lower.indexOf(q, from)) {
    if (idx > from) segments.push({ text: text.slice(from, idx), hit: false });
    segments.push({ text: text.slice(idx, idx + q.length), hit: true });
    from = idx + q.length;
  }
  if (from < text.length) segments.push({ text: text.slice(from), hit: false });
  return segments;
}

/** Options in relevance order, each with its highlight segments. */
const ranked = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return props.options.map((o) => ({ o, hits: highlightSegments(o.label, "") }));
  return [...filtered.value]
    .map((o, idx) => ({ o, idx, score: matchScore(o, q) }))
    .sort((a, b) => a.score - b.score || a.idx - b.idx)
    .map((r) => ({ o: r.o, hits: highlightSegments(r.o.label, q) }));
});

function toggle() {
  open.value = !open.value;
  if (open.value) {
    query.value = "";
    nextTick(() => searchRef.value?.focus());
  }
}

function pick(value: string) {
  model.value = value;
  open.value = false;
}

function clearAll() {
  model.value = "";
  open.value = false;
}

function onDocumentClick(event: MouseEvent) {
  if (rootRef.value && !rootRef.value.contains(event.target as Node)) open.value = false;
}
watch(open, (v) => {
  if (v) document.addEventListener("click", onDocumentClick);
  else document.removeEventListener("click", onDocumentClick);
});
onBeforeUnmount(() => document.removeEventListener("click", onDocumentClick));
</script>

<template>
  <div ref="rootRef" class="ssel">
    <button
      type="button"
      class="ssel-toggle"
      :class="{ 'ssel-placeholder': isAll }"
      :aria-label="ariaLabel ?? allLabel"
      :aria-expanded="open"
      :disabled="disabled"
      @click="toggle"
    >
      <span class="ssel-label">{{ buttonLabel }}</span>
      <span class="ssel-caret">▾</span>
    </button>
    <div v-if="open" class="ssel-panel" @keydown.escape="open = false">
      <input
        v-model="query"
        ref="searchRef"
        type="text"
        class="ssel-search"
        :placeholder="$t('adHocPutAway.searchPlaceholder')"
      />
      <div class="ssel-list">
        <div class="ssel-item" :class="{ selected: isAll }" @click="clearAll">
          {{ allLabel }}
          <span v-if="isAll" class="ssel-check">✓</span>
        </div>
        <label
          v-for="r in ranked"
          :key="r.o.value"
          class="ssel-item"
          :class="{ selected: model === r.o.value }"
          @click="pick(r.o.value)"
        >
          <span class="ssel-item-label"><span v-for="(seg, i) in r.hits" :key="i" :class="{ 'ssel-hit': seg.hit }">{{ seg.text }}</span></span>
          <span v-if="model === r.o.value" class="ssel-check">✓</span>
        </label>
        <div v-if="freeMatch" class="ssel-item" @click="pick(freeMatch)">
          {{ $t('adHocPutAway.useTypedValue', { value: freeMatch }) }}
        </div>
        <div v-if="filtered.length === 0 && !freeMatch" class="ssel-item muted">{{ $t('adHocPutAway.noMatch') }}</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ssel {
  position: relative;
}
.ssel-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.375rem;
  width: 100%;
  padding: 0.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--text);
  font-size: 1rem;
  cursor: pointer;
  text-align: left;
}
.ssel-toggle:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ssel-placeholder .ssel-label {
  color: var(--muted);
}
.ssel-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ssel-caret {
  font-size: 0.625rem;
  color: var(--muted);
}
.ssel-panel {
  position: absolute;
  top: calc(100% + 0.25rem);
  left: 0;
  z-index: 30;
  min-width: 100%;
  width: max-content;
  max-width: 21.25rem;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: 0 6px 18px rgba(15, 23, 32, 0.14);
  padding: 0.375rem;
}
.ssel-search {
  width: 100%;
  padding: 0.375rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 0.875rem;
  margin-bottom: 0.25rem;
  box-sizing: border-box;
  background: var(--surface);
  color: var(--text);
}
.ssel-list {
  max-height: 16.25rem;
  overflow-y: auto;
}
.ssel-item {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.3125rem 0.5rem;
  font-size: 0.875rem;
  white-space: nowrap;
  cursor: pointer;
  border-radius: var(--radius);
}
.ssel-item:hover {
  background: var(--surface);
  filter: brightness(0.95);
}
.ssel-item.selected {
  color: var(--primary);
  font-weight: 600;
}
.ssel-item-label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ssel-hit {
  font-weight: 700;
  color: var(--primary);
}
.ssel-item.muted {
  color: var(--muted);
  cursor: default;
}
.ssel-check {
  font-size: 0.6875rem;
  margin-left: auto;
}
</style>
