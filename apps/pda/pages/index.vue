<template>
  <div>
    <div class="welcome">
      <p class="welcome__greeting">{{ $t('home.greeting', { name: currentUser?.displayName || $t('home.operatorFallback') }) }}</p>
      <h2 class="welcome__title">{{ $t('home.prompt') }}</h2>
    </div>

    <section v-if="showReceivingSection" class="menu-section">
      <h3 class="menu-section__title">{{ $t('home.sections.receivingPutaway') }}</h3>
      <div class="menu-grid">
        <NuxtLink v-if="flowSteps.receiving" to="/receiving" class="menu-card">
          <div class="menu-card__icon menu-card__icon--receiving">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>
              <path d="m3.3 7 8.7 5 8.7-5"/>
              <path d="M12 22V12"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.receiving.title') }}</p>
        </NuxtLink>

        <NuxtLink v-if="cnReceiving" to="/manual-receiving" class="menu-card">
          <div class="menu-card__icon menu-card__icon--manual-receiving">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>
              <path d="m3.3 7 8.7 5 8.7-5"/>
              <path d="M12 22V12"/>
              <path d="m8 11 2 2 4-4"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.manualReceiving.title') }}</p>
        </NuxtLink>

        <NuxtLink v-if="cnReceiving" to="/receiving-cn-scan" class="menu-card">
          <div class="menu-card__icon menu-card__icon--receiving-scan">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>
              <path d="m3.3 7 8.7 5 8.7-5"/>
              <path d="M12 22V12"/>
              <path d="M3 12h4v3H3z"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.receivingScan.title') }}</p>
        </NuxtLink>

        <NuxtLink v-if="flowSteps['put-away']" to="/put-away" class="menu-card">
          <div class="menu-card__icon menu-card__icon--putaway">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 9h18v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9Z"/>
              <path d="m3 9 9-6 9 6"/>
              <path d="M12 3v6"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.putAway.title') }}</p>
        </NuxtLink>

        <NuxtLink v-if="flowSteps['ad-hoc-put-away']" to="/ad-hoc-put-away" class="menu-card">
          <div class="menu-card__icon menu-card__icon--adhoc-putaway">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>
              <path d="m3.3 7 8.7 5 8.7-5"/>
              <path d="M12 22V12"/>
              <path d="m7 12 5 5 5-5"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.adHocPutAway.title') }}</p>
        </NuxtLink>
      </div>
    </section>

    <section class="menu-section">
      <h3 class="menu-section__title">{{ $t('home.sections.pickingPacking') }}</h3>
      <div class="menu-grid">
        <NuxtLink v-if="flowSteps.picking" to="/picking" class="menu-card">
          <div class="menu-card__icon menu-card__icon--picking">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M5 21v-6"/>
              <path d="M12 21V9"/>
              <path d="M19 21V3"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.picking.title') }}</p>
        </NuxtLink>

        <NuxtLink v-if="flowSteps['label-printing']" to="/label-printing" class="menu-card">
          <div class="menu-card__icon menu-card__icon--label-printing">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M6 9V3h12v6"/>
              <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>
              <rect x="6" y="14" width="12" height="8" rx="1"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.labelPrinting.title') }}</p>
        </NuxtLink>

        <NuxtLink v-if="flowSteps.labeling" to="/labeling" class="menu-card">
          <div class="menu-card__icon menu-card__icon--labeling">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 2H2v10l9.3 9.3a1.7 1.7 0 0 0 2.4 0l7.6-7.6a1.7 1.7 0 0 0 0-2.4Z"/>
              <circle cx="7" cy="7" r="1.5"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.labeling.title') }}</p>
        </NuxtLink>

        <NuxtLink v-if="flowSteps['label-check']" to="/label-check" class="menu-card">
          <div class="menu-card__icon menu-card__icon--label-check">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 2H2v10l9.3 9.3a1.7 1.7 0 0 0 2.4 0l7.6-7.6a1.7 1.7 0 0 0 0-2.4Z"/>
              <circle cx="7" cy="7" r="1.5"/>
              <path d="m14 9 2 2 4-4"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.labelCheck.title') }}</p>
        </NuxtLink>

        <NuxtLink v-if="flowSteps.verify" to="/pack" class="menu-card">
          <div class="menu-card__icon menu-card__icon--verify2">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="8" y="2" width="8" height="4" rx="1"/>
              <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>
              <path d="m9 14 2 2 4-4"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.verify.title') }}</p>
        </NuxtLink>

        <NuxtLink v-if="flowSteps.packaging" to="/packaging" class="menu-card">
          <div class="menu-card__icon menu-card__icon--packaging">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>
              <path d="m3.3 7 8.7 5 8.7-5"/>
              <path d="M12 22V12"/>
              <path d="M8.5 5.5 15.5 10.5"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.packaging.title') }}</p>
        </NuxtLink>
      </div>
    </section>

    <section v-if="showInventorySection" class="menu-section">
      <h3 class="menu-section__title">{{ $t('home.sections.inventoryManagement') }}</h3>
      <div class="menu-grid">
        <NuxtLink v-if="flowSteps['shelf-exchange']" to="/shelf-exchange" class="menu-card">
          <div class="menu-card__icon menu-card__icon--shelf-exchange">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M8 3 4 7l4 4"/>
              <path d="M4 7h16"/>
              <path d="m16 21 4-4-4-4"/>
              <path d="M20 17H4"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.shelfExchange.title') }}</p>
        </NuxtLink>

        <NuxtLink v-if="flowSteps['goods-verify']" to="/goods-verify" class="menu-card">
          <div class="menu-card__icon menu-card__icon--verify">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/>
              <path d="m9 12 2 2 4-4"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.goodsVerify.title') }}</p>
        </NuxtLink>

        <NuxtLink v-if="flowSteps['put-back']" to="/put-back" class="menu-card">
          <div class="menu-card__icon menu-card__icon--putback">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M9 14 4 9l5-5"/>
              <path d="M4 9h10a6 6 0 0 1 6 6v6"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.putBack.title') }}</p>
        </NuxtLink>

        <NuxtLink to="/print-product-label" class="menu-card">
          <div class="menu-card__icon menu-card__icon--product-label">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M6 9V3h12v6"/>
              <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>
              <rect x="6" y="14" width="12" height="8" rx="1"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.printProductLabel.title') }}</p>
        </NuxtLink>

        <NuxtLink v-if="flowSteps['stock-search']" to="/stock-search" class="menu-card">
          <div class="menu-card__icon menu-card__icon--stock-search">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="8"/>
              <path d="m21 21-4.3-4.3"/>
              <path d="M11 8v6"/>
              <path d="M8 11h6"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.stockSearch.title') }}</p>
        </NuxtLink>

        <NuxtLink v-if="flowSteps['internal-transfer']" to="/internal-transfer" class="menu-card">
          <div class="menu-card__icon menu-card__icon--internal-transfer">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M8 3 4 7l4 4"/>
              <path d="M4 7h16"/>
              <path d="m16 21 4-4-4-4"/>
              <path d="M20 17H4"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.internalTransfer.title') }}</p>
        </NuxtLink>

        <!-- <NuxtLink to="/latency-test" class="menu-card">
          <div class="menu-card__icon menu-card__icon--latency">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="13" r="8"/>
              <path d="M12 9v4l2.5 2.5"/>
              <path d="M9 2h6"/>
            </svg>
          </div>
          <p class="menu-card__title">{{ $t('home.menu.latencyTest.title') }}</p>
        </NuxtLink> -->
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
definePageMeta({ title: "meta.warehouse" });

const { t } = useI18n();
useHead({ title: t("meta.warehouse") });

const { currentUser } = useAuth();
const { flowSteps, cnReceiving } = useFlowSteps();

// Hide a section heading entirely when every flow-step gate in it is off.
// flowSteps is a readonly ref — unwrap with .value here (the template
// auto-unwraps, which is why the per-card gates work but these computeds
// silently saw undefined and hid sections 1 & 3).
const showReceivingSection = computed(
  () =>
    flowSteps.value.receiving ||
    cnReceiving.value ||
    flowSteps.value["put-away"] ||
    flowSteps.value["ad-hoc-put-away"]
);
const showInventorySection = computed(
  () =>
    flowSteps.value["shelf-exchange"] ||
    flowSteps.value["goods-verify"] ||
    flowSteps.value["put-back"] ||
    flowSteps.value["stock-search"] ||
    flowSteps.value["internal-transfer"]
);
</script>

<style scoped>
.welcome {
  margin-bottom: 1.5rem;
}

.welcome__greeting {
  margin: 0;
  color: var(--muted);
  font-size: 0.9375rem;
}

.welcome__title {
  margin: 0.25rem 0 0;
  font-size: 1.375rem;
  font-weight: 700;
  color: var(--text);
}

.menu-section {
  margin-bottom: 1.5rem;
}

.menu-section__title {
  margin: 0 0 0.6rem;
  font-size: 0.9375rem;
  font-weight: 700;
  color: var(--muted);
}

.menu-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 0.6rem;
}

@media (max-width: 360px) {
  .menu-grid {
    grid-template-columns: 1fr;
  }
}

.menu-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  padding: 0.7rem;
  transition: transform 0.15s ease, box-shadow 0.15s ease, border-color 0.15s ease;
}

.menu-card:hover {
  transform: translateY(-2px);
  box-shadow: 0 8px 20px rgba(0, 0, 0, 0.08);
  border-color: var(--primary);
  text-decoration: none;
}

.menu-card__icon {
  width: 2.75rem;
  height: 2.75rem;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 0.6rem;
  margin-bottom: 0.3rem;
  color: white;
}

.menu-card__icon svg {
  width: 1.375rem;
  height: 1.375rem;
}

.menu-card__icon--receiving { background: linear-gradient(135deg, #00bfa5, #00a693); }
.menu-card__icon--picking { background: linear-gradient(135deg, #3b82f6, #2563eb); }
.menu-card__icon--internal-transfer { background: linear-gradient(135deg, #6366f1, #4f46e5); }
.menu-card__icon--labeling { background: linear-gradient(135deg, #f43f5e, #e11d48); }
.menu-card__icon--label-check { background: linear-gradient(135deg, #f97316, #ea580c); }
.menu-card__icon--label-printing { background: linear-gradient(135deg, #fb7185, #f43f5e); }
.menu-card__icon--product-label { background: linear-gradient(135deg, #38bdf8, #0ea5e9); }
.menu-card__icon--putaway { background: linear-gradient(135deg, #f59e0b, #d97706); }
.menu-card__icon--putback { background: linear-gradient(135deg, #8b5cf6, #7c3aed); }
.menu-card__icon--verify { background: linear-gradient(135deg, #10b981, #059669); }
.menu-card__icon--verify2 { background: linear-gradient(135deg, #06b6d4, #0891b2); }
.menu-card__icon--packaging { background: linear-gradient(135deg, #a16207, #ca8a04); }
.menu-card__icon--stock-search { background: linear-gradient(135deg, #ec4899, #db2777); }
.menu-card__icon--adhoc-putaway { background: linear-gradient(135deg, #f97316, #ea580c); }
.menu-card__icon--shelf-exchange { background: linear-gradient(135deg, #0d9488, #0f766e); }
.menu-card__icon--manual-receiving { background: linear-gradient(135deg, #14b8a6, #0d9488); }
.menu-card__icon--receiving-scan { background: linear-gradient(135deg, #6366f1, #4f46e5); }
.menu-card__icon--latency { background: linear-gradient(135deg, #64748b, #475569); }

.menu-card__title {
  margin: 0;
  font-size: 1rem;
  font-weight: 700;
  color: var(--text);
}
</style>
