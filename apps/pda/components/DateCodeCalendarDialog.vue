<template>
  <div v-if="open" class="modal-backdrop" @click.self="close">
    <div class="modal date-code-picker">
      <h3 class="picker__title">{{ $t("adHocPutAway.picker.title") }}</h3>

      <!-- Quick entry: full date YYYYMMDD. A complete, valid 8-digit date
           jumps the calendar to that month and selects the day; an
           impossible date shows an explicit error instead of silently
           rolling over (e.g. 20261332). -->
      <label class="picker__fulldate">
        <span class="picker__fulldate-label">{{ $t("adHocPutAway.picker.fullDateLabel") }}</span>
        <input
          v-model="fullDate"
          type="text"
          inputmode="numeric"
          pattern="[0-9]*"
          class="picker__manual"
          :placeholder="$t('adHocPutAway.picker.fullDatePlaceholder')"
          @input="onFullDateInput"
        />
      </label>
      <div v-if="dateError" class="picker__error">{{ $t("adHocPutAway.picker.dateError") }}</div>

      <!-- Month header + grid. Hand-rolled Monday-first calendar — no
           <input type="date"> (ugly/inconsistent in the Chrome 101 fleet
           WebView) and no new dependency. -->
      <div class="picker__header">
        <button type="button" class="picker__nav" :aria-label="$t('adHocPutAway.picker.prevMonth')" @click="shiftMonth(-1)">‹</button>
        <span class="picker__month">{{ monthLabel }}</span>
        <button type="button" class="picker__nav" :aria-label="$t('adHocPutAway.picker.nextMonth')" @click="shiftMonth(1)">›</button>
      </div>
      <div class="picker__grid">
        <span v-for="(w, i) in weekdayLabels" :key="'w' + i" class="picker__weekday">{{ w }}</span>
        <button
          v-for="(cell, i) in cells"
          :key="'d' + i"
          type="button"
          class="picker__day"
          :class="{ 'picker__day--empty': !cell, 'picker__day--selected': !!cell && isSameDay(cell) }"
          :disabled="!cell"
          @click="cell && select(cell)"
        >
          {{ cell ? cell.getDate() : '' }}
        </button>
      </div>

      <div v-if="preview" class="picker__preview">
        <span>{{ $t("adHocPutAway.picker.preview") }}</span>
        <strong class="picker__preview-code">{{ preview }}</strong>
      </div>

      <!-- Manual override: keeps the old input-box path for operators who
           already know the 4-digit code (posted verbatim, label format). -->
      <input
        v-model="override"
        type="text"
        inputmode="numeric"
        pattern="[0-9]*"
        class="picker__manual"
        :placeholder="$t('adHocPutAway.picker.manualPlaceholder')"
        @input="onOverrideInput"
      />

      <div class="picker__actions">
        <button v-if="initialCode" type="button" class="btn btn--secondary" @click="clearCode">
          {{ $t("adHocPutAway.picker.clear") }}
        </button>
        <button type="button" class="btn btn--secondary" @click="close">
          {{ $t("adHocPutAway.picker.cancel") }}
        </button>
        <button type="button" class="btn btn--primary" :disabled="!preview" @click="confirm">
          {{ $t("adHocPutAway.picker.confirm") }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { labelDateCodeFromDate, parseYmdInput } from "~/utils/dateCode";

// Date-code picker for ad-hoc put-away (owner request 2026-12): tapping the
// item card's date code opens a calendar; picking a day previews and applies
// the flow-format YYWW code (ISO week, via labelDateCodeFromDate). The
// manual override keeps the previous direct-entry behaviour.
const props = defineProps<{
  open: boolean;
  initialCode?: string;
  /** Flow dateCodeFormat ("wwyy" | "yyww") — applied on top of the canonical ISO week code. */
  format: "wwyy" | "yyww";
}>();
const emit = defineEmits<{
  (e: "update:open", value: boolean): void;
  (e: "confirm", code: string): void;
}>();

const { locale } = useI18n();

const view = ref<{ year: number; month: number }>({ year: 0, month: 0 });
const selectedDate = ref<Date | null>(null);
const override = ref("");
const fullDate = ref("");
const dateError = ref(false);

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    const now = new Date();
    view.value = { year: now.getFullYear(), month: now.getMonth() };
    selectedDate.value = null;
    override.value = props.initialCode ?? "";
    fullDate.value = "";
    dateError.value = false;
  },
  { immediate: true }
);

function close() {
  emit("update:open", false);
}

function select(date: Date) {
  selectedDate.value = date;
  override.value = "";
  fullDate.value = "";
  dateError.value = false;
}

// Last action wins among the three quick entries (YYYYMMDD / 4-digit week
// code / calendar day): each one clears the others.
function onFullDateInput() {
  const raw = fullDate.value.trim();
  if (!raw) {
    dateError.value = false;
    return;
  }
  if (!/^\d{8}$/.test(raw)) {
    // Incomplete — wait for the full 8 digits before jumping.
    if (/^\d+$/.test(raw)) dateError.value = false;
    return;
  }
  const parsed = parseYmdInput(raw);
  if (!parsed) {
    dateError.value = true;
    return;
  }
  dateError.value = false;
  selectedDate.value = parsed;
  override.value = "";
  view.value = { year: parsed.getFullYear(), month: parsed.getMonth() };
}

function onOverrideInput() {
  // Typing the 4-digit week code is a new choice — drop the picked day.
  if (override.value.trim()) {
    selectedDate.value = null;
    fullDate.value = "";
    dateError.value = false;
  }
}

function clearCode() {
  // Empty confirm = wipe the current code.
  emit("confirm", "");
  close();
}

function confirm() {
  if (!preview.value) return;
  emit("confirm", preview.value);
  close();
}

function shiftMonth(delta: number) {
  const d = new Date(view.value.year, view.value.month + delta, 1);
  view.value = { year: d.getFullYear(), month: d.getMonth() };
}

const monthLabel = computed(() =>
  new Intl.DateTimeFormat(locale.value, { year: "numeric", month: "long" }).format(
    new Date(view.value.year, view.value.month, 1)
  )
);

// Monday-first weekday header (ISO week convention).
const weekdayLabels = computed(() => {
  const fmt = new Intl.DateTimeFormat(locale.value, { weekday: "short" });
  // 2023-01-02 is a Monday.
  return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2023, 0, 2 + i)));
});

const cells = computed<(Date | null)[]>(() => {
  const first = new Date(view.value.year, view.value.month, 1);
  const daysInMonth = new Date(view.value.year, view.value.month + 1, 0).getDate();
  const offset = (first.getDay() + 6) % 7; // Monday = 0
  const out: (Date | null)[] = Array.from({ length: offset }, () => null);
  for (let d = 1; d <= daysInMonth; d++) out.push(new Date(view.value.year, view.value.month, d));
  while (out.length % 7 !== 0) out.push(null);
  return out;
});

function isSameDay(date: Date): boolean {
  return !!selectedDate.value && date.toDateString() === selectedDate.value.toDateString();
}

// The code that Confirm will apply: a 4-digit manual override wins (posted
// verbatim, same as the old input box); otherwise the selected date converts
// through the ISO-week + flow-format path.
const preview = computed<string | null>(() => {
  const manual = override.value.trim();
  if (/^\d{4}$/.test(manual)) return manual;
  if (selectedDate.value) return labelDateCodeFromDate(selectedDate.value, props.format);
  return null;
});
</script>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}

.modal {
  background: var(--surface);
  border-radius: 1rem;
  padding: 1rem;
  width: 100%;
  max-width: 20rem;
  max-height: calc(100vh - 2rem);
  overflow-y: auto;
}

.date-code-picker {
  width: min(20rem, calc(100vw - 2rem));
}

.picker__title {
  margin: 0 0 0.75rem;
  font-size: 1rem;
}

.picker__fulldate {
  display: block;
  margin-bottom: 0.75rem;
}

.picker__fulldate-label {
  display: block;
  font-size: 0.75rem;
  color: var(--text-secondary, #777);
  margin-bottom: 0.25rem;
}

.picker__fulldate .picker__manual {
  margin-top: 0;
}

.picker__error {
  margin: -0.5rem 0 0.5rem;
  font-size: 0.8125rem;
  color: var(--danger, #dc2626);
}

.picker__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 0.5rem;
}

.picker__nav {
  width: 2rem;
  height: 2rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: transparent;
  font-size: 1.1rem;
  line-height: 1;
}

.picker__month {
  font-weight: 600;
  font-size: 0.9375rem;
}

.picker__grid {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  gap: 2px;
}

.picker__weekday {
  font-size: 0.6875rem;
  color: var(--text-secondary, #777);
  text-align: center;
  padding: 0.25rem 0;
}

.picker__day {
  height: 2.25rem;
  border: 1px solid transparent;
  border-radius: var(--radius);
  background: transparent;
  font-size: 0.875rem;
}

.picker__day:disabled {
  visibility: hidden;
}

.picker__day--selected {
  background: var(--primary, #2563eb);
  color: #fff;
}

.picker__preview {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-top: 0.75rem;
  padding: 0.5rem 0.625rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 0.875rem;
}

.picker__preview-code {
  font-size: 1.0625rem;
  letter-spacing: 0.06em;
}

.picker__manual {
  margin-top: 0.5rem;
  width: 100%;
  box-sizing: border-box;
  padding: 0.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 0.9375rem;
}

.picker__actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 0.75rem;
}
</style>
