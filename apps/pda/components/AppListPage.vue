<template>
  <div>
    <slot name="header" />
    <div v-if="filters?.length || searchPlaceholder || hasActions" class="list-toolbar">
      <div v-if="filters?.length" class="filters">
        <button
          v-for="opt in filters"
          :key="opt.value"
          class="filter-chip"
          :class="{ 'filter-chip--active': filter === opt.value }"
          @click="emit('update:filter', opt.value)"
        >
          {{ $t(opt.labelKey) }}
        </button>
      </div>

      <div class="search-row">
        <input
          v-if="searchPlaceholder"
          :value="search"
          class="search"
          type="text"
          enterkeyhint="search"
          :inputmode="searchInputmode"
          :placeholder="$t(searchPlaceholder)"
          @input="onSearchInput"
          @keydown.enter="onSearchCommit"
          @blur="onSearchCommit"
        />
        <slot name="toolbar-actions" />
        <button
          type="button"
          class="refresh-btn"
          :aria-label="$t('common.refresh')"
          :disabled="loading"
          @click="reload()"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>
        </button>
      </div>
    </div>

    <p v-if="loading && empty" class="empty">{{ $t('common.loading') }}</p>
    <p v-else-if="error" class="empty" style="color: var(--danger);">{{ $t('common.errorPrefix', { message: error }) }}</p>
    <p v-else-if="notice" class="empty" style="color: #92400e;">{{ notice }}</p>
    <p v-else-if="empty" class="empty">{{ emptyText ? $t(emptyText) : '' }}</p>

    <div v-else class="list-panel">
      <slot />
    </div>

    <div v-if="!empty && !hideFooter" class="list-footer">
      <span class="list-footer__count">{{ $t('common.showingOf', { shown, total }) }}</span>
      <button
        v-if="hasMore"
        type="button"
        class="btn btn--small"
        :disabled="loading"
        @click="emit('load-more')"
      >
        {{ $t('common.loadMore') }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
export interface AppListFilterOption {
  labelKey: string;
  value: string;
}

/**
 * Shared list-page scaffold (spec 2026-10-04 PDA app rewrite): sticky toolbar
 * (filter chips + refresh + search), loading/error/empty states, 50-row
 * load-more footer, and useVisibleReload wiring (mount / visibility regain /
 * SSE topics). Pages own the fetch logic; they rebuild the query from
 * `search`/`filter` and reload on `apply` (search applies debounced while
 * typing and immediately on Enter/blur; filter-chip changes apply
 * immediately) and `load-more`.
 */
const props = defineProps<{
  search?: string;
  /** When set the search input renders; omit for lists without search. */
  searchPlaceholder?: string;
  /** Optional `inputmode` for the search input (e.g. "numeric" to open the
   *  numeric keyboard on mobile). */
  searchInputmode?: string;
  filters?: AppListFilterOption[];
  filter?: string;
  loading: boolean;
  error?: string | null;
  /** True when there is nothing to render (drives loading/empty states). */
  empty: boolean;
  emptyText?: string;
  shown: number;
  total: number;
  hasMore: boolean;
  /** Re-fetch keeping the loaded row count (visibility regain / SSE). */
  reload: () => void | Promise<void>;
  topics?: string[];
  /** Warning-style message that replaces the list (e.g. issue-report summary). */
  notice?: string | null;
  hideFooter?: boolean;
  /** False = search stays client-side (no `apply` on search commit). */
  applyOnSearch?: boolean;
}>();

const emit = defineEmits<{
  "update:search": [value: string];
  "update:filter": [value: string];
  /** Search committed (Enter/blur) or filter changed — reset and reload. */
  apply: [];
  "load-more": [];
}>();

const slots = useSlots();
const hasActions = computed(() => Boolean(slots["toolbar-actions"]));

// The search keyword applies as the operator types (debounced), and
// immediately on Enter/blur — blur alone proved unreliable on devices
// (dismissing the keyboard does not always blur the input).
// `lastAppliedSearch` skips a redundant reload when the value has not changed
// since the last apply.
//
// Background-window timer throttling (BUG: occluded windows clamp
// setTimeout to ≥1s, and heavily-hidden ones to 1/min — observed when
// operating the app through remote control): the debounced apply would not
// fire until the window became visible again. A `searchDirty` flag plus a
// visibility/focus flush ensures a typed-but-unapplied search is committed
// as soon as the page is seen again, instead of only on the next unrelated
// reload.
let lastAppliedSearch = props.search ?? "";
let searchDebounce: ReturnType<typeof setTimeout> | null = null;
let searchDirty = false;

function applySearch() {
  if (props.applyOnSearch === false) return;
  const value = props.search ?? "";
  if (value === lastAppliedSearch) return;
  lastAppliedSearch = value;
  emit("apply");
}

function onSearchInput(event: Event) {
  emit("update:search", (event.target as HTMLInputElement).value);
  searchDirty = props.applyOnSearch !== false;
  if (searchDebounce) clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => {
    searchDebounce = null;
    searchDirty = false;
    applySearch();
  }, 400);
}

/** Commit a typed-but-unapplied search right away — on Enter/blur, and when
 *  the window becomes visible/focused again (timer-throttled background). */
function flushSearch() {
  if (searchDebounce) {
    clearTimeout(searchDebounce);
    searchDebounce = null;
  }
  if (searchDirty) {
    searchDirty = false;
    applySearch();
  }
}

function onSearchCommit() {
  flushSearch();
}

onBeforeUnmount(() => {
  if (searchDebounce) clearTimeout(searchDebounce);
});

// Wake flush: visibility regain / window focus (covers the timer-throttled
// occluded-window case; harmless no-op when nothing is pending).
function onWakeFlush() {
  flushSearch();
}
document.addEventListener("visibilitychange", onWakeFlush);
window.addEventListener("focus", onWakeFlush);
onBeforeUnmount(() => {
  document.removeEventListener("visibilitychange", onWakeFlush);
  window.removeEventListener("focus", onWakeFlush);
});

watch(
  () => props.filter,
  () => {
    lastAppliedSearch = props.search ?? "";
    emit("apply");
  }
);

useVisibleReload(() => props.reload(), props.topics);
</script>

<style scoped>
.filters {
  display: flex;
  gap: 0.5rem;
  margin-bottom: 0.5rem;
  overflow-x: auto;
  padding-bottom: 0.25rem;
}

.refresh-btn {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 2.25rem;
  border: 1px solid var(--border);
  border-radius: 9999px;
  background: var(--surface);
  color: var(--muted);
  cursor: pointer;
}

.search-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.search-row .search {
  flex: 1;
  margin-bottom: 0;
}

.refresh-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.list-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-top: 0.75rem;
}

.list-footer__count {
  font-size: 0.8125rem;
  color: var(--muted);
}
</style>
