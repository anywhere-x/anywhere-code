<template>
  <div class="browser-panel" :class="{ 'is-running': running }">
    <div class="bp-shell">
      <div class="bp-chrome">
        <form class="bp-toolbar" @submit.prevent="onGo">
          <div class="bp-nav-group">
          <button type="button" class="bp-btn" :title="t('workspace.browser.back')" :aria-label="t('workspace.browser.back')" :disabled="!running || !state?.canGoBack" @click="onGoBack">
            <el-icon><ArrowLeft /></el-icon>
          </button>
          <button type="button" class="bp-btn" :title="t('workspace.browser.forward')" :aria-label="t('workspace.browser.forward')" :disabled="!running || !state?.canGoForward" @click="onGoForward">
            <el-icon><ArrowRight /></el-icon>
          </button>
          <button type="button" class="bp-btn" :title="t('workspace.browser.reload')" :aria-label="t('workspace.browser.reloadPage')" :disabled="!running || !!dnsRetry" @click="onReload">
            <el-icon :class="{ 'is-loading': state?.loading || dnsRetry }"><RefreshRight /></el-icon>
          </button>
          </div>
          <input
            ref="addressInputEl"
            v-model="address"
            class="bp-address"
            type="text"
            :aria-label="t('workspace.browser.addressLabel')"
            spellcheck="false"
            :placeholder="running ? t('workspace.browser.addressPlaceholderActive') : t('workspace.browser.addressPlaceholderIdle')"
            :title="displayedUrl || ''"
            @focus="onAddressFocus"
            @blur="onAddressBlur"
            @keydown.esc.prevent="onAddressEscape"
          />
          <div class="bp-action-group">
          <button
            type="button"
            class="bp-btn"
            :class="{ 'is-active': !!fixedViewport }"
            :title="fixedViewport ? t('workspace.browser.layoutFitTitle') : t('workspace.browser.layoutFixedTitle')"
            :aria-label="fixedViewport ? t('workspace.browser.layoutFitAria') : t('workspace.browser.layoutFixedAria')"
            @click="toggleLayoutMode"
          >
            <svg class="bp-action-icon" viewBox="0 0 16 16" aria-hidden="true">
              <rect x="1.8" y="2.4" width="8.8" height="7.1" rx="1.2" />
              <path d="M5 12.3h2.4M6.2 9.6v2.7M12.2 5.1h2v8.5h-5.6v-2.2M10.3 11.5h2.2" />
            </svg>
          </button>
          <button
            type="button"
            class="bp-btn"
            :class="{ 'is-active': picking }"
            :title="elementBtnTitle"
            :aria-label="elementBtnTitle"
            :disabled="!running || !!dnsFailure"
            @click="togglePick"
          >
            <!-- Element-picker icon: pointer + click ripple (design icon set, tinted by the text colour). -->
            <svg class="bp-glyph" viewBox="0 0 1024 1024" aria-hidden="true">
              <path fill="currentColor" d="M620.8 179.2c12.8 12.8 6.4 32-6.4 44.8-19.2 6.4-38.4 6.4-44.8-12.8-44.8-70.4-128-115.2-217.6-115.2-140.8 0-256 115.2-256 256 0 89.6 44.8 166.4 115.2 217.6 19.2 6.4 19.2 25.6 12.8 38.4-12.8 19.2-32 19.2-44.8 12.8C89.6 563.2 32 460.8 32 352c0-179.2 140.8-320 320-320 108.8 0 211.2 57.6 268.8 147.2zM326.4 332.8l243.2 601.6 83.2-243.2c6.4-19.2 19.2-32 38.4-38.4L934.4 576 326.4 332.8z m25.6-57.6L960 518.4c32 12.8 51.2 51.2 38.4 83.2-6.4 19.2-19.2 32-38.4 38.4l-243.2 83.2L633.6 960c-12.8 32-44.8 51.2-83.2 38.4-19.2-6.4-32-19.2-38.4-38.4L268.8 358.4c-12.8-32 6.4-70.4 38.4-83.2 12.8-6.4 32-6.4 44.8 0z"/>
            </svg>
          </button>
          <el-dropdown trigger="click" placement="bottom-end" @command="onMoreCommand">
            <button
              type="button"
              class="bp-btn"
              :class="{ 'is-active': !!state?.devtools }"
              :title="t('workspace.browser.moreActions')"
              :aria-label="t('workspace.browser.moreActions')"
            >
              <svg class="bp-action-icon bp-more-icon" viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="3" cy="8" r="1" />
                <circle cx="8" cy="8" r="1" />
                <circle cx="13" cy="8" r="1" />
              </svg>
            </button>
            <template #dropdown>
              <el-dropdown-menu class="bp-more-menu">
                <el-dropdown-item command="external" :disabled="!running || !state?.url">
                  <svg class="bp-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M9 2h5v5M14 2 8 8" />
                    <path d="M12 9.5V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.5" />
                  </svg>
                  <span>{{ t("workspace.browser.openInSystem") }}</span>
                </el-dropdown-item>
                <el-dropdown-item command="devtools" :disabled="!running" :class="{ 'is-current': !!state?.devtools }">
                  <!-- Devtools icon: a bug (design icon set, tinted by the text colour). -->
                  <svg class="bp-menu-glyph" viewBox="0 0 1024 1024" aria-hidden="true">
                    <path fill="currentColor" d="M928 576h-96.32V365.333333l86.826667-86.613333c12.48-12.48 12.48-32.746667 0.106666-45.226667-12.586667-12.586667-32.853333-12.48-45.333333-0.106666L786.453333 320H237.226667l-86.933334-86.613333c-12.48-12.48-32.746667-12.48-45.226666 0.106666-12.48 12.48-12.48 32.746667 0.106666 45.226667l87.146667 86.933333V576H96c-17.706667 0-32 14.293333-32 32s14.293333 32 32 32h96.32v29.653333c-0.213333 1.493333-0.32 2.986667-0.32 4.48 0 50.24 13.546667 97.493333 37.546667 138.986667l-92.053334 92.16c-12.48 12.48-12.48 32.746667 0 45.226667 6.293333 6.293333 14.4 9.386667 22.613334 9.386666s16.426667-3.093333 22.613333-9.386666l85.12-85.226667c58.773333 64.106667 146.346667 104.96 244.16 104.96 97.813333 0 185.493333-40.853333 244.16-104.96l85.226667 85.333333c6.293333 6.293333 14.4 9.386667 22.613333 9.386667s16.426667-3.093333 22.613333-9.386667c12.48-12.48 12.48-32.746667 0-45.226666l-92.16-92.266667c23.893333-41.493333 37.44-88.746667 37.44-138.986667 0-1.493333-0.106667-2.986667-0.32-4.48V640H928c17.706667 0 32-14.293333 32-32s-14.293333-32-32-32zM543.573333 904.533333c0.32-1.706667 0.426667-3.413333 0.426667-5.226666V544c0-17.706667-14.293333-32-32-32s-32 14.293333-32 32v355.413333c0 1.813333 0.106667 3.52 0.426667 5.226667-124.8-13.973333-222.08-109.76-224.426667-226.133333 0.213333-1.386667 0.32-2.773333 0.32-4.16V384h511.36v290.24c0 1.386667 0.106667 2.773333 0.213333 4.16-2.24 116.373333-99.52 212.16-224.32 226.133333z"/>
                    <path fill="currentColor" d="M352 256h320c10.24 0 19.733333-4.8 25.813333-13.013333 5.973333-8.213333 7.786667-18.773333 4.8-28.48C674.453333 124.48 597.76 64 512 64c-85.866667 0-162.453333 60.48-190.506667 150.506667-3.093333 9.706667-1.28 20.266667 4.8 28.48 5.973333 8.213333 15.466667 13.013333 25.706667 13.013333z m160-128c43.84 0 84.48 24.533333 110.08 64H401.92c25.6-39.466667 66.24-64 110.08-64z"/>
                  </svg>
                  <span>{{ state?.devtools ? t("workspace.browser.closeConsole") : t("workspace.browser.openConsole") }}</span>
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          </div>
        </form>

        <!-- Fixed-size config bar: two "label + control" groups centred, separated by a vertical divider.
             Size/zoom values are shown by the controls themselves (no duplicated readout row); only the actual
             zoom ratio of "fit panel" is added next to it — the one piece of information the control cannot express. -->
        <div v-if="fixedViewport" class="bp-sizebar">
          <div class="bp-sizebar-controls">
            <div class="bp-sizebar-group">
              <span class="bp-sizebar-label">{{ t("workspace.browser.size") }}</span>
              <el-select v-model="sizeSel" class="bp-select" size="small" :aria-label="t('workspace.browser.viewportSizeAria')" @change="onViewportSizeChange">
                <el-option v-for="preset in SIZE_PRESETS" :key="`${preset.w}x${preset.h}`" :label="`${preset.w} × ${preset.h}`" :value="`${preset.w}x${preset.h}`" />
                <el-option :label="t('workspace.browser.customSize')" value="custom" />
              </el-select>
              <template v-if="sizeSel === 'custom'">
                <el-input-number
                  v-model="customW"
                  @change="onViewportSizeChange"
                  class="bp-num"
                  size="small"
                  :min="200"
                  :max="7680"
                  :step="10"
                  :controls="false"
                  :title="t('workspace.browser.widthTitle')"
                  :aria-label="t('workspace.browser.customWidthAria')"
                />
                <span class="bp-x">×</span>
                <el-input-number
                  v-model="customH"
                  @change="onViewportSizeChange"
                  class="bp-num"
                  size="small"
                  :min="200"
                  :max="4320"
                  :step="10"
                  :controls="false"
                  :title="t('workspace.browser.heightTitle')"
                  :aria-label="t('workspace.browser.customHeightAria')"
                />
              </template>
            </div>
            <span class="bp-sizebar-sep" aria-hidden="true"></span>
            <div class="bp-sizebar-group">
              <span class="bp-sizebar-label">{{ t("workspace.browser.zoom") }}</span>
              <el-select v-model="zoomSel" class="bp-select bp-zoom" size="small" :aria-label="t('workspace.browser.zoomAria')">
                <el-option :label="t('workspace.browser.fitPanel')" value="fit" />
                <el-option v-for="zoom in ZOOM_STEPS" :key="zoom" :label="`${zoom}%`" :value="String(zoom)" />
              </el-select>
              <span v-if="zoomSel === 'fit'" class="bp-zoom-actual">{{ Math.round(zoomFactor * 100) }}%</span>
            </div>
          </div>
        </div>
      </div>

      <div v-if="running && state?.phase === 'crashed'" class="bp-status">
        {{ t("workspace.browser.crashed") }}
      </div>
      <div v-if="running && state?.loadError && !dnsFailure" class="bp-status">{{ state.loadError }}</div>
      <div v-if="running && state?.phase === 'failed' && !dnsFailure" class="bp-status bp-status-action">
        <span>{{ t("workspace.browser.surfaceTimeout") }}</span>
        <button type="button" @click="retrySurface">{{ t("workspace.browser.retry") }}</button>
      </div>

      <div ref="viewportEl" class="bp-viewport" :class="{ 'is-fixed': !!fixedViewport, 'is-fit': !!fixedViewport && zoomSel === 'fit', 'has-dns-failure': !!dnsFailure }" @scroll="publishPlacement">
        <div v-if="dnsFailure" class="bp-dns-page">
          <div role="status">
            <el-icon class="bp-dns-icon" aria-hidden="true"><Warning /></el-icon>
            <h2>{{ t('workspace.browser.siteUnreachable') }}</h2>
            <p>{{ dnsHostname ? t('workspace.browser.dnsFailureHost', { hostname: dnsHostname }) : t('workspace.browser.dnsFailureGeneric') }}</p>
            <ul>
              <li>{{ t('workspace.browser.dnsCheckAddress') }}</li>
              <li>{{ t('workspace.browser.dnsCheckConnection') }}</li>
            </ul>
            <p class="bp-dns-code"><code>{{ dnsFailure.code }}</code></p>
          </div>
          <button type="button" class="bp-dns-retry" :disabled="!!dnsRetry" @click="retryDnsFailure">
            {{ dnsRetry ? t('workspace.browser.retrying') : t('workspace.browser.dnsReload') }}
          </button>
        </div>
        <div ref="stageEl" class="bp-stage" :style="stageStyle">
          <div v-if="preparing && !dnsFailure" class="bp-preparing" role="status" aria-live="polite">
            <span class="bp-spinner" aria-hidden="true"></span>
            <strong>{{ t("workspace.browser.preparing") }}</strong>
            <span>{{ t("workspace.browser.preparingHint") }}</span>
          </div>
          <div
            v-if="picking"
            class="bp-pick-layer"
            tabindex="0"
            @mousemove="onPickMove"
            @click.prevent.stop="onPickClick"
            @keydown.esc.prevent.stop="cancelPick"
          >
            <div v-if="hoverHit" class="bp-highlight" :style="highlightStyle"></div>
          </div>
        </div>

        <div v-if="picking && hoverHit" class="bp-inspect-card is-floating" :style="cardStyle">
          <div class="bp-inspect-tip">{{ t("workspace.browser.inspectTip") }}</div>
          <div class="bp-inspect-head">
            <span class="bp-inspect-tag">{{ hoverHit.tag }}</span>
            <span v-if="hoverHit.id" class="bp-inspect-id">#{{ hoverHit.id }}</span>
            <span class="bp-inspect-size">{{ hoverHit.rect.width }}×{{ hoverHit.rect.height }}</span>
          </div>
          <div v-if="hoverHit.classes" class="bp-inspect-classes">.{{ hoverHit.classes.split(/\s+/).join(".") }}</div>
          <div v-if="hoverHit.frame" class="bp-inspect-frame">iframe · {{ hoverHit.frame }}</div>
          <div v-if="hoverHit.text" class="bp-inspect-text">{{ hoverHit.text }}</div>
          <dl class="bp-inspect-styles">
            <div><dt>display</dt><dd>{{ hoverHit.styles.display }}</dd></div>
            <div><dt>position</dt><dd>{{ hoverHit.styles.position }}</dd></div>
            <div><dt>font</dt><dd>{{ hoverHit.styles.fontSize }}</dd></div>
            <div><dt>color</dt><dd>{{ hoverHit.styles.color }}</dd></div>
            <div><dt>margin</dt><dd>{{ hoverHit.styles.margin }}</dd></div>
            <div><dt>padding</dt><dd>{{ hoverHit.styles.padding }}</dd></div>
          </dl>
        </div>

        <div v-if="annotationDraft" class="bp-annotation-card is-floating" :style="annotationCardStyle">
          <div class="bp-annotation-title">{{ t("workspace.browser.annotationTitle") }}</div>
          <div class="bp-annotation-source" :title="annotationDraft.source.url">
            {{ annotationElementLabel }} · {{ annotationPageLabel }}
          </div>
          <div v-if="annotationDraft.image" class="bp-annotation-preview">
            <img :src="annotationDraft.image.data" :alt="t('workspace.browser.annotationPreviewAlt')" />
          </div>
          <textarea
            v-model="annotationComment"
            class="bp-annotation-comment"
            :placeholder="t('workspace.browser.annotationCommentPlaceholder')"
            :aria-label="t('workspace.browser.annotationCommentLabel')"
            rows="3"
            :disabled="annotationCaptureState === 'capturing'"
          ></textarea>
          <p v-if="annotationCaptureState === 'capturing'" class="bp-annotation-status">
            {{ t("workspace.browser.annotationCapturing") }}
          </p>
          <p v-else-if="annotationCaptureState === 'error'" class="bp-annotation-error">
            {{ annotationError || t("workspace.browser.annotationCaptureFailed") }}
          </p>
          <p v-else-if="annotationSubmitError" class="bp-annotation-error">
            {{ annotationSubmitError }}
          </p>
          <p v-if="annotationDraft.image?.clipped" class="bp-annotation-status">
            {{ t("workspace.browser.annotationClipped") }}
          </p>
          <div class="bp-annotation-actions">
            <button type="button" class="bp-annotation-cancel" @click="cancelAnnotation">
              {{ t("workspace.browser.annotationCancel") }}
            </button>
            <button
              v-if="annotationCaptureState === 'error'"
              type="button"
              class="bp-annotation-retry"
              @click="retryAnnotationCapture"
            >{{ t("workspace.browser.annotationRetry") }}</button>
            <button
              type="button"
              class="bp-annotation-confirm"
              :disabled="annotationCaptureState !== 'ready' || !!pendingAnnotationResultId"
              @click="confirmAnnotation"
            >{{ t("workspace.browser.annotationConfirm") }}</button>
          </div>
        </div>

        <div v-if="!running" class="bp-empty">
          <div class="bp-empty-badge"><el-icon><Compass /></el-icon></div>
          <p class="bp-empty-title">{{ t("workspace.browser.emptyTitle") }}</p>
          <p class="bp-empty-desc">{{ t("workspace.browser.emptyDesc") }}</p>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { appStorage } from "../../utils/appStorage";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { ArrowLeft, ArrowRight, Compass, RefreshRight, Warning } from "../../icons/element";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { useAppStore } from "../../stores/app";
import {
  SESSION_BUS_EVENTS,
  useSessionBus,
  type BrowserElementConsumedPayload,
} from "../../composables/useSessionBus";
import {
  BROWSER_SIZE_PRESETS,
  BROWSER_VIEWPORT_PREF_KEY,
  BROWSER_ZOOM_STEPS,
  browserAddressDisplay,
  buildBrowserElementDescriptor,
  currentBrowserGuestState,
  nextBrowserLayoutSize,
  parseBrowserViewportPrefs,
  shouldShowBrowserPreparing,
} from "../../composables/browserPanelState";
import {
  normalizeBrowserUrl,
  browserTabsForSession,
  refreshBrowserSnapshot,
  reportGuestPanelActive,
  useEmbeddedBrowser,
} from "../../composables/useEmbeddedBrowser";
import {
  browserGuestViewportRevision,
  markBrowserGuestViewportChange,
  deactivateBrowserGuestPlacement,
  publishBrowserGuestPlacement,
  requestBrowserGuestSurfaceRetry,
} from "../../composables/browserGuestPlacement";
import type { BrowserGuestViewport, EmbeddedBrowserInspectHit } from "../../types/embeddedBrowser";
import { elementChipLabel, splitElementDescriptorSource, type ElementDescriptorSource } from "../../utils/elementDescriptor";
import type { BrowserAnnotationInput, BrowserAnnotationResult } from "../../types/browserAnnotations";
import { captureAnnotationImage, type AnnotationImageResult } from "../../utils/browserAnnotationImage";
import { useLocale } from "../../composables/useLocale";

const props = withDefaults(defineProps<{
  active?: boolean;
  /** Product owner; explicit page props never fall back to another session's guest. */
  sessionId?: string;
  tabId?: string;
  guestId?: string;
}>(), { active: true });
defineExpose({
  // The webview and product overlays share one DOM compositing layer, so no capture hand-off is needed.
  async prepareOverlay(): Promise<void> {},
  async restoreOverlay(): Promise<void> {},
});

const store = useAppStore();
const bus = useSessionBus();
const { t } = useLocale();
const {
  guestStates,
  guestIntents,
  navigate,
  goBack,
  goForward,
  reload,
  toggleDevtools,
} = useEmbeddedBrowser();
const productSessionId = computed(() => props.sessionId ?? store.currentSessionId ?? "");
const tab = computed(() => {
  const tabs = browserTabsForSession(productSessionId.value);
  if (props.tabId || props.guestId) return tabs.find((item) =>
    (!props.tabId || item.tabId === props.tabId) && (!props.guestId || item.guestId === props.guestId));
  return tabs.find((item) => item.guestId === productSessionId.value) ?? tabs[0];
});
// Surface placement, controls and generation fences use the internal guest key.
const sessionId = computed(() => tab.value?.guestId ?? (props.tabId || props.guestId ? "" : productSessionId.value));
const intent = computed(() => guestIntents.get(sessionId.value) ?? null);
const state = computed(() =>
  currentBrowserGuestState(intent.value, guestStates.get(sessionId.value)),
);
const running = computed(() => intent.value !== null);
const manualDnsFailure = computed(() => {
  const failure = state.value?.manualDnsFailure;
  return failure?.code === "ERR_NAME_NOT_RESOLVED" ? failure : null;
});
// Main clears the failure at navigation start. Keep the current page visible until the retry settles.
const dnsRetry = shallowRef<NonNullable<typeof manualDnsFailure.value> | null>(null);
watch([sessionId, () => intent.value?.generation], () => { dnsRetry.value = null; }, { flush: "sync" });
const dnsFailure = computed(() => manualDnsFailure.value ?? dnsRetry.value);
const dnsHostname = computed(() => {
  const failure = dnsFailure.value;
  if (!failure) return "";
  if (failure.failedHostname) return failure.failedHostname;
  try {
    return new URL(failure.url).hostname;
  } catch {
    return "";
  }
});
const displayedUrl = computed(() => dnsFailure.value?.url ?? state.value?.url);
const preparing = computed(() =>
  shouldShowBrowserPreparing(running.value, props.active, state.value),
);
const addressInputEl = ref<HTMLInputElement | null>(null);
const viewportEl = ref<HTMLDivElement | null>(null);
const stageEl = ref<HTMLDivElement | null>(null);
const address = ref("");
/** The blur right after submitting navigation must not refill the old URL (otherwise the new address flickers with the old value). */
let skipBlurRevert = false;

const SIZE_PRESETS = BROWSER_SIZE_PRESETS;
const ZOOM_STEPS = BROWSER_ZOOM_STEPS;
function loadViewportPrefs() {
  try {
    return parseBrowserViewportPrefs(appStorage.getItem(BROWSER_VIEWPORT_PREF_KEY));
  } catch {
    return parseBrowserViewportPrefs(null);
  }
}
const loadedPrefs = loadViewportPrefs();
const sizeSel = ref(loadedPrefs.sizeSel);
const lastFixedSize = ref(loadedPrefs.lastFixedSize);
const customW = ref(loadedPrefs.customW);
const customH = ref(loadedPrefs.customH);
const zoomSel = ref(loadedPrefs.zoomSel);
const panelSize = ref({ w: 1280, h: 800 });

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
}
const fixedViewport = computed(() => {
  if (sizeSel.value === "custom") {
    return { w: clamp(customW.value, 200, 7680, 1280), h: clamp(customH.value, 200, 4320, 800) };
  }
  return SIZE_PRESETS.find((preset) => `${preset.w}x${preset.h}` === sizeSel.value) ?? null;
});
const zoomFactor = computed(() => {
  const fixed = fixedViewport.value;
  if (!fixed) return 1;
  if (zoomSel.value !== "fit") return Math.max(0.1, Number(zoomSel.value) / 100 || 1);
  return Math.min(panelSize.value.w / fixed.w, panelSize.value.h / fixed.h);
});
const viewportIntent = computed<BrowserGuestViewport>(() => fixedViewport.value
  ? { kind: "fixed", width: fixedViewport.value.w, height: fixedViewport.value.h, scale: zoomFactor.value }
  : { kind: "adaptive" });
const stageStyle = computed(() => fixedViewport.value
  ? {
      width: `${fixedViewport.value.w * zoomFactor.value}px`,
      height: `${fixedViewport.value.h * zoomFactor.value}px`,
    }
  : undefined);

const displayScale = computed(() => {
  const logical = state.value?.cssSize;
  if (!logical) return zoomFactor.value;
  const fixed = fixedViewport.value;
  const width = fixed ? fixed.w * zoomFactor.value : panelSize.value.w;
  const height = fixed ? fixed.h * zoomFactor.value : panelSize.value.h;
  return Math.max(0.01, Math.min(width / logical.w, height / logical.h));
});

function persistViewportPrefs(): void {
  try {
    appStorage.setItem(BROWSER_VIEWPORT_PREF_KEY, JSON.stringify({
      sizeSel: sizeSel.value,
      lastFixedSize: lastFixedSize.value,
      customW: customW.value,
      customH: customH.value,
      zoomSel: zoomSel.value,
    }));
  } catch {
    /* Storage being unavailable does not affect browser interaction. */
  }
}
function onViewportSizeChange(): void {
  markBrowserGuestViewportChange(sessionId.value);
  void nextTick(publishPlacement);
}
function toggleLayoutMode(): void {
  const next = nextBrowserLayoutSize(sizeSel.value, lastFixedSize.value);
  sizeSel.value = next.sizeSel;
  lastFixedSize.value = next.lastFixedSize;
  onViewportSizeChange();
}
watch(sizeSel, (value) => {
  if (value !== "adaptive") lastFixedSize.value = value;
});
watch([sizeSel, lastFixedSize, customW, customH, zoomSel], persistViewportPrefs);

/** Refill the address bar with the attempted URL on failure, or the current page URL. */
function syncAddress(): void {
  address.value = dnsFailure.value?.url ?? browserAddressDisplay(displayedUrl.value);
}

// Write the address bar again whenever the URL, the session or the guest generation changes (an unsubmitted draft is discarded too — facts
// win, the draft is only transient). Watching url alone misses two cases: two sessions sitting on the same URL (the url string does not change,
// the watcher never fires → the address bar stays empty), and the same URL under a new generation after a crash rebuild.
watch(
  [displayedUrl, () => !!dnsFailure.value, sessionId, () => intent.value?.generation],
  () => syncAddress(),
  { immediate: true },
);

// Fallback: the panel is visible and the browser runs but no URL is available (a frame was missed when the agent opened the page before
// the panel mounted, or a generation mismatch made the state look like another instance), so pull Main's authoritative snapshot once — the URL is a session
// fact, a missing projection must self-heal rather than wait for a user action.
let reportedMissingUrl = "";
watch(
  [() => props.active, running, () => state.value?.url],
  () => {
    if (!props.active || !running.value || state.value?.url) return;
    if (import.meta.env?.DEV) {
      const signature = `${sessionId.value}:${intent.value?.generation}:${guestStates.get(sessionId.value)?.generation}`;
      if (signature !== reportedMissingUrl) {
        reportedMissingUrl = signature;
        console.warn("[browser] 面板在跑但投影里没有网址，拉快照补齐", {
          sessionId: sessionId.value,
          intentGeneration: intent.value?.generation,
          stateGeneration: guestStates.get(sessionId.value)?.generation,
        });
      }
    }
    void refreshBrowserSnapshot();
  },
  { immediate: true },
);

function onAddressFocus(event: FocusEvent): void {
  // Same as desktop browsers: focusing selects all so typing overwrites.
  (event.target as HTMLInputElement | null)?.select();
}

function onAddressBlur(): void {
  if (skipBlurRevert) {
    skipBlurRevert = false;
    return;
  }
  // Blur abandons unsubmitted input: clearing it or filling junk both fall back to the page's real URL.
  syncAddress();
}

function onAddressEscape(): void {
  skipBlurRevert = true;
  syncAddress();
  addressInputEl.value?.blur();
}

function onGo(): void {
  const failure = dnsFailure.value;
  const url = failure && address.value === failure.url ? failure.url : normalizeBrowserUrl(address.value);
  if (!sessionId.value || !url) return;
  skipBlurRevert = true;
  if (url === failure?.url) {
    void retryDnsFailure();
  } else {
    dnsRetry.value = null;
    void navigate(sessionId.value, url);
  }
  addressInputEl.value?.blur();
}
function onGoBack(): void {
  dnsRetry.value = null;
  if (sessionId.value) void goBack(sessionId.value);
}
function onGoForward(): void {
  dnsRetry.value = null;
  if (sessionId.value) void goForward(sessionId.value);
}
function onReload(): void {
  if (dnsFailure.value) void retryDnsFailure();
  else if (sessionId.value) void reload(sessionId.value);
}
async function retryDnsFailure(): Promise<void> {
  const failure = manualDnsFailure.value;
  const guest = intent.value;
  if (!failure || dnsRetry.value || !guest || !props.active) return;
  // Each attempt owns its pending state independently, even when Main reports the same URL again.
  const attempt = { ...failure };
  dnsRetry.value = attempt;
  try {
    await navigate(guest.sessionId, failure.url);
  } finally {
    if (dnsRetry.value === attempt) dnsRetry.value = null;
  }
}
function retrySurface(): void {
  const current = intent.value;
  if (current) requestBrowserGuestSurfaceRetry(current.sessionId, current.generation);
}
function onToggleConsole(): void { if (sessionId.value) void toggleDevtools(sessionId.value); }
function onMoreCommand(command: string | number | object): void {
  if (command === "external") void onOpenExternal();
  else if (command === "devtools") onToggleConsole();
}
async function onOpenExternal(): Promise<void> {
  const url = state.value?.url;
  if (!url) return;
  const error = await window.anywhereDesktop?.openExternal?.(url);
  if (error) ElMessage.error(error);
}

const picking = ref(false);
const pickedDescriptor = ref<string | null>(null);
const hoverHit = ref<EmbeddedBrowserInspectHit | null>(null);
const hoverSource = ref<(ElementDescriptorSource & { sessionId: string }) | null>(null);
const hoverViewport = ref<{ width: number; height: number } | null>(null);
const pointer = ref({ x: 0, y: 0 });
type AnnotationDraft = {
  source: ElementDescriptorSource & { sessionId: string };
  logicalViewport: { width: number; height: number };
  descriptor: string;
  hit: EmbeddedBrowserInspectHit;
  revision: number;
  image?: AnnotationImageResult;
};
const annotationDraft = ref<AnnotationDraft | null>(null);
const annotationComment = ref("");
const annotationCaptureState = ref<"capturing" | "ready" | "error">("capturing");
const annotationError = ref<string | null>(null);
const annotationSubmitError = ref<string | null>(null);
let panelAlive = true;
let selectionRevision = 0;
let probeSequence = 0;
let lastProbeAt = 0;
let offElementConsumed: (() => void) | null = null;
let offAnnotationResult: (() => void) | null = null;
const pendingAnnotationResultId = ref<string | null>(null);
if (bus) {
  offElementConsumed = bus.on<BrowserElementConsumedPayload>(SESSION_BUS_EVENTS.browserElementConsumed, payload => {
    const selected = pickedDescriptor.value;
    if (!selected) return;
    const selectedSource = splitElementDescriptorSource(selected).source;
    // A legacy token has no tab identity. It can only be consumed when its exact descriptor is
    // identified; never invent an ID from the currently visible page.
    if (!payload) {
      if (!selectedSource) pickedDescriptor.value = null;
      return;
    }
    if (payload.descriptor && payload.descriptor !== selected) return;
    if (selectedSource?.tabId && payload.tabId !== selectedSource.tabId) return;
    if (!selectedSource && payload.tabId) return;
    pickedDescriptor.value = null;
  });
  offAnnotationResult = bus.on<BrowserAnnotationResult>(SESSION_BUS_EVENTS.browserAnnotationResult, result => {
    if (!pendingAnnotationResultId.value || result?.id !== pendingAnnotationResultId.value) return;
    pendingAnnotationResultId.value = null;
    if (result.accepted) {
      retireAnnotation();
      return;
    }
    annotationSubmitError.value = result.error || t("workspace.browser.annotationRejected");
  });
}
const elementBtnTitle = computed(() => {
  if (picking.value) return t("workspace.browser.pickActiveTitle");
  return t("workspace.browser.pickTitle");
});
function currentPickSource(): (ElementDescriptorSource & { sessionId: string }) | null {
  const current = intent.value;
  const currentState = state.value;
  const currentTab = tab.value;
  if (!current || !currentState || !currentTab?.tabId) return null;
  if (currentState.sessionId !== current.sessionId || currentState.generation !== current.generation) return null;
  if (currentTab.guestId !== current.sessionId) return null;
  return {
    sessionId: current.sessionId,
    tabId: currentTab.tabId,
    generation: current.generation,
    url: currentState.url || "",
  };
}
function samePickSource(
  left: (ElementDescriptorSource & { sessionId: string }) | null,
  right: (ElementDescriptorSource & { sessionId: string }) | null,
): boolean {
  return !!left && !!right && left.sessionId === right.sessionId
    && left.tabId === right.tabId && left.generation === right.generation && left.url === right.url;
}
function clearPickState(): void {
  hoverHit.value = null;
  hoverSource.value = null;
  hoverViewport.value = null;
  pickedDescriptor.value = null;
  probeSequence += 1;
  selectionRevision += 1;
}
function retireAnnotation(): void {
  pendingAnnotationResultId.value = null;
  annotationDraft.value = null;
  annotationComment.value = "";
  annotationError.value = null;
  annotationSubmitError.value = null;
  pickedDescriptor.value = null;
  selectionRevision += 1;
}
function captureBridge(): ((sessionId: string, generation: number) => Promise<import("../../utils/browserAnnotationImage").BrowserGuestCapture>) | null {
  const guestCapture = (window.anywhereDesktop?.browser as unknown as {
    guestCapture?: (sessionId: string, generation: number) => Promise<import("../../utils/browserAnnotationImage").BrowserGuestCapture>;
  } | undefined)?.guestCapture;
  return typeof guestCapture === "function" ? guestCapture : null;
}
async function captureAnnotation(draft: AnnotationDraft): Promise<void> {
  const capture = captureBridge();
  if (!capture) {
    annotationCaptureState.value = "error";
    annotationError.value = t("workspace.browser.annotationCaptureUnavailable");
    return;
  }
  annotationCaptureState.value = "capturing";
  annotationError.value = null;
  annotationSubmitError.value = null;
  try {
    const image = await captureAnnotationImage({
      sessionId: draft.source.sessionId,
      generation: draft.source.generation,
      hit: draft.hit,
      expectedViewport: draft.logicalViewport,
      capture,
    });
    // An older capture may finish after the user cancelled it and started a new draft. It no
    // longer owns any renderer state and must return without touching the current draft.
    if (!panelAlive || !props.active || annotationDraft.value?.revision !== draft.revision) return;
    const current = currentPickSource();
    const latestViewport = state.value?.cssSize;
    if (!samePickSource(draft.source, current)
      || !latestViewport || latestViewport.w !== draft.logicalViewport.width || latestViewport.h !== draft.logicalViewport.height) {
      retireAnnotation();
      return;
    }
    annotationDraft.value = { ...draft, image };
    annotationCaptureState.value = "ready";
  } catch (error) {
    if (!panelAlive || !props.active || annotationDraft.value?.revision !== draft.revision) return;
    const current = currentPickSource();
    const latestViewport = state.value?.cssSize;
    if (!samePickSource(draft.source, current)
      || !latestViewport || latestViewport.w !== draft.logicalViewport.width || latestViewport.h !== draft.logicalViewport.height) {
      retireAnnotation();
      return;
    }
    annotationCaptureState.value = "error";
    annotationError.value = error instanceof Error ? error.message : String(error);
  }
}
function beginAnnotation(
  hit: EmbeddedBrowserInspectHit,
  source: ElementDescriptorSource & { sessionId: string },
  logicalViewport: { width: number; height: number },
): void {
  const descriptor = buildBrowserElementDescriptor(hit, source);
  const draft: AnnotationDraft = {
    source,
    logicalViewport,
    descriptor,
    hit,
    revision: ++selectionRevision,
  };
  annotationDraft.value = draft;
  annotationComment.value = "";
  picking.value = false;
  hoverHit.value = null;
  hoverSource.value = null;
  void captureAnnotation(draft);
}
function retryAnnotationCapture(): void {
  const current = annotationDraft.value;
  const source = currentPickSource();
  const viewport = state.value?.cssSize;
  if (!current || !source || !samePickSource(current.source, source)
    || !viewport || viewport.w !== current.logicalViewport.width || viewport.h !== current.logicalViewport.height) {
    retireAnnotation();
    return;
  }
  const draft = { ...current, revision: ++selectionRevision };
  annotationDraft.value = draft;
  void captureAnnotation(draft);
}
function cancelAnnotation(): void {
  retireAnnotation();
}
function confirmAnnotation(): void {
  const draft = annotationDraft.value;
  const current = currentPickSource();
  if (!draft?.image || annotationCaptureState.value !== "ready" || !!pendingAnnotationResultId.value
    || draft.revision !== selectionRevision || !current || !samePickSource(draft.source, current)) return;
  const id = crypto.randomUUID();
  const payload: BrowserAnnotationInput = {
    id,
    imageId: id,
    source: { tabId: draft.source.tabId, url: draft.source.url, generation: draft.source.generation },
    descriptor: draft.descriptor,
    comment: annotationComment.value.trim(),
    image: { id, name: `browser-annotation-${id}.png`, media_type: draft.image.mediaType, data: draft.image.data },
  };
  if (!bus) {
    annotationCaptureState.value = "error";
    annotationError.value = t("workspace.browser.annotationRejected");
    return;
  }
  pendingAnnotationResultId.value = id;
  bus.emit(SESSION_BUS_EVENTS.browserAnnotationCreated, payload);
}
const annotationElementLabel = computed(() => annotationDraft.value ? elementChipLabel(annotationDraft.value.descriptor) : "");
const annotationPageLabel = computed(() => {
  const url = annotationDraft.value?.source.url || "";
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.pathname === "/" ? "" : parsed.pathname}`.slice(0, 48);
  } catch {
    return url.slice(0, 48);
  }
});
const annotationCardStyle = computed(() => ({
  left: `${Math.max(6, Math.min(pointer.value.x + 16, panelSize.value.w - 300))}px`,
  top: `${Math.max(6, Math.min(pointer.value.y + 18, panelSize.value.h - 310))}px`,
}));
function togglePick(): void {
  picking.value = !picking.value;
  hoverHit.value = null;
  hoverSource.value = null;
  hoverViewport.value = null;
  if (picking.value) void nextTick(() => viewportEl.value?.querySelector<HTMLElement>(".bp-pick-layer")?.focus());
}
function cancelPick(): void {
  picking.value = false;
  hoverHit.value = null;
  hoverSource.value = null;
  hoverViewport.value = null;
  probeSequence += 1;
}
function onWindowKeydown(event: KeyboardEvent): void {
  if (picking.value && event.key === "Escape") {
    event.preventDefault();
    cancelPick();
  }
}
async function onPickMove(event: MouseEvent): Promise<void> {
  const layer = event.currentTarget as HTMLElement;
  const rect = layer.getBoundingClientRect();
  pointer.value = { x: event.clientX - rect.left, y: event.clientY - rect.top };
  const now = performance.now();
  if (now - lastProbeAt < 60) return;
  lastProbeAt = now;
  const current = intent.value;
  const source = currentPickSource();
  const logicalViewport = state.value?.cssSize;
  if (!current || !source || !logicalViewport?.w || !logicalViewport?.h) {
    hoverHit.value = null;
    hoverSource.value = null;
    hoverViewport.value = null;
    return;
  }
  const sourceViewport = { width: logicalViewport.w, height: logicalViewport.h };
  const sequence = ++probeSequence;
  const scale = displayScale.value;
  try {
    const hit = await window.anywhereDesktop?.browser.guestInspect(
      current.sessionId,
      current.generation,
      pointer.value.x / scale,
      pointer.value.y / scale,
    ) as EmbeddedBrowserInspectHit | null | undefined;
    if (sequence === probeSequence && samePickSource(source, currentPickSource())) {
      hoverHit.value = hit ?? null;
      hoverSource.value = hit ? source : null;
      hoverViewport.value = hit ? sourceViewport : null;
    }
  } catch {
    if (sequence === probeSequence) {
      hoverHit.value = null;
      hoverSource.value = null;
      hoverViewport.value = null;
    }
  }
}
function onPickClick(): void {
  const hit = hoverHit.value;
  const source = hoverSource.value;
  const viewport = hoverViewport.value;
  const currentViewport = state.value?.cssSize;
  if (!hit || !source || !viewport || !samePickSource(source, currentPickSource())
    || !currentViewport || currentViewport.w !== viewport.width || currentViewport.h !== viewport.height) {
    hoverHit.value = null;
    hoverSource.value = null;
    hoverViewport.value = null;
    return;
  }
  pickedDescriptor.value = buildBrowserElementDescriptor(hit, source);
  beginAnnotation(hit, source, viewport);
  hoverHit.value = null;
  hoverSource.value = null;
  hoverViewport.value = null;
}
const highlightStyle = computed(() => {
  const hit = hoverHit.value;
  const scale = displayScale.value;
  return hit ? {
    left: `${hit.rect.x * scale}px`,
    top: `${hit.rect.y * scale}px`,
    width: `${hit.rect.width * scale}px`,
    height: `${hit.rect.height * scale}px`,
  } : undefined;
});
const cardStyle = computed(() => ({
  left: `${Math.max(6, Math.min(pointer.value.x + 16, panelSize.value.w - 276))}px`,
  top: `${Math.max(6, Math.min(pointer.value.y + 18, panelSize.value.h - 190))}px`,
}));

function publishPlacement(): void {
  const current = intent.value;
  const stage = stageEl.value;
  const viewportElement = viewportEl.value;
  if (!current || !stage || !viewportElement) return;
  const stageRect = stage.getBoundingClientRect();
  const viewportRect = viewportElement.getBoundingClientRect();
  const clipLeft = Math.max(stageRect.left, viewportRect.left);
  const clipTop = Math.max(stageRect.top, viewportRect.top);
  const clipRight = Math.min(stageRect.right, viewportRect.right);
  const clipBottom = Math.min(stageRect.bottom, viewportRect.bottom);
  publishBrowserGuestPlacement({
    sessionId: current.sessionId,
    generation: current.generation,
    // The host retains the webview and its viewport while the inline error owns this slot.
    active: props.active && !dnsFailure.value && clipRight > clipLeft && clipBottom > clipTop,
    preparing: preparing.value,
    suspendInput: picking.value || !!annotationDraft.value,
    rect: {
      x: stageRect.left,
      y: stageRect.top,
      width: stageRect.width,
      height: stageRect.height,
    },
    clip: {
      x: clipLeft,
      y: clipTop,
      width: Math.max(0, clipRight - clipLeft),
      height: Math.max(0, clipBottom - clipTop),
    },
    viewport: viewportIntent.value,
    viewportRevision: browserGuestViewportRevision(current.sessionId),
  }, current.generation);
}

let resizeObserver: ResizeObserver | null = null;
let layoutRaf = 0;
function scheduleObservedLayout(): void {
  if (layoutRaf) return;
  layoutRaf = requestAnimationFrame(() => {
    layoutRaf = 0;
    const element = viewportEl.value;
    if (!element) return;
    // Measure the actual slot after observer delivery, then let fixed-fit style settle.
    // Hidden slots never replace the last usable size with zero.
    if (element.clientWidth > 0 && element.clientHeight > 0) {
      const w = element.clientWidth;
      const h = element.clientHeight;
      if (panelSize.value.w !== w || panelSize.value.h !== h) panelSize.value = { w, h };
    }
    void nextTick(publishPlacement);
  });
}
let reportedPanelIdentity = "";
function reportPanelActivity(active: boolean, target = intent.value): void {
  if (!target) return;
  const identity = `${target.sessionId}:${target.generation}:${active}`;
  if (identity === reportedPanelIdentity) return;
  reportedPanelIdentity = identity;
  void reportGuestPanelActive(target.sessionId, target.generation, active);
}
watch(sessionId, (_sessionId, oldSessionId) => {
  const oldIntent = oldSessionId ? guestIntents.get(oldSessionId) : null;
  if (oldIntent) {
    deactivateBrowserGuestPlacement(oldSessionId, oldIntent.generation);
    reportPanelActivity(false, oldIntent);
  }
  // The address is switched to the new session's URL by the sync watcher above (not cleared here, to avoid a blank bar when switching between sessions on the same URL).
  retireAnnotation();
  clearPickState();
  cancelPick();
});
// A navigation or guest rebuild invalidates only this tab's in-flight hover/selection evidence.
watch(
  [sessionId, () => state.value?.url, () => state.value?.loading, () => intent.value?.generation],
  (_value, _oldValue) => {
    retireAnnotation();
    clearPickState();
  },
);
watch(
  () => props.active,
  active => {
    if (!active) {
      retireAnnotation();
      clearPickState();
      cancelPick();
    }
  },
);
watch(() => !!dnsFailure.value, (failed) => {
  if (failed) {
    retireAnnotation();
    clearPickState();
    cancelPick();
  }
});
watch(
  [() => props.active, viewportIntent, intent, preparing, picking, annotationDraft, () => !!dnsFailure.value],
  () => {
    reportPanelActivity(props.active);
    void nextTick(publishPlacement);
  },
  { flush: "post" },
);
onMounted(() => {
  persistViewportPrefs();
  reportPanelActivity(props.active);
  window.addEventListener("keydown", onWindowKeydown);
  window.addEventListener("resize", publishPlacement);
  window.addEventListener("scroll", publishPlacement, true);
  void nextTick(() => {
    const element = viewportEl.value;
    if (!element || !("ResizeObserver" in window)) return;
    resizeObserver = new ResizeObserver(scheduleObservedLayout);
    resizeObserver.observe(element);
    if (stageEl.value) resizeObserver.observe(stageEl.value);
    publishPlacement();
  });
});
onBeforeUnmount(() => {
  panelAlive = false;
  retireAnnotation();
  clearPickState();
  cancelPick();
  window.removeEventListener("keydown", onWindowKeydown);
  window.removeEventListener("resize", publishPlacement);
  window.removeEventListener("scroll", publishPlacement, true);
  resizeObserver?.disconnect();
  if (layoutRaf) cancelAnimationFrame(layoutRaf);
  layoutRaf = 0;
  const current = intent.value;
  if (current) {
    deactivateBrowserGuestPlacement(current.sessionId, current.generation);
    reportPanelActivity(false, current);
  }
  offElementConsumed?.();
  offAnnotationResult?.();
  pendingAnnotationResultId.value = null;
});
</script>

<style scoped>
.browser-panel { display:flex; flex:1 1 auto; height:100%; min-width:0; min-height:0; padding:var(--space-2) var(--space-2-5) var(--space-2-5); background:var(--color-bg-secondary); box-sizing:border-box; }
.browser-panel.is-running { background:transparent; }
.bp-shell { display:flex; flex:1 1 auto; min-width:0; min-height:0; flex-direction:column; overflow:hidden; background:var(--color-bg-primary); border:1px solid var(--color-border-lighter); border-radius:var(--radius-md); }
.is-running > .bp-shell { background:transparent; }
.bp-chrome { position:relative; z-index:20; display:flex; flex-direction:column; padding:0; border-bottom:1px solid var(--color-border-lighter); background:var(--color-bg-primary); }
.bp-toolbar { display:flex; align-items:center; height:var(--size-12); padding:0 var(--space-3); gap:var(--space-2); user-select:none; box-sizing:border-box; }
.bp-nav-group,.bp-action-group { display:flex; align-items:center; gap:var(--space-0-5); flex-shrink:0; }
.bp-btn { display:inline-flex; align-items:center; justify-content:center; width:var(--size-8); height:var(--size-8); padding:0; border:0; border-radius:var(--radius-md); background:transparent; color:var(--color-text-tertiary); cursor:pointer; flex-shrink:0; transition:background var(--transition-fast),color var(--transition-fast),opacity var(--transition-fast); }
.bp-btn:hover:not(:disabled) { background:var(--color-bg-hover); color:var(--color-text-primary); }
.bp-btn.is-active { background:var(--color-bg-selected); color:var(--color-text-primary); }
.bp-btn:disabled { opacity:.4; cursor:default; }.bp-close { margin-left:var(--space-1-5); }
.bp-action-icon { width:var(--size-4); height:var(--size-4); fill:none; stroke:currentColor; stroke-width:1.35; stroke-linecap:round; stroke-linejoin:round; }
.bp-more-icon circle { fill:currentColor; stroke:none; }
/* Design icon set (filled): the same size as handwritten icons, colour follows the button/menu text colour. */
.bp-glyph { width:var(--size-4); height:var(--size-4); fill:currentColor; }
.bp-address { flex:1 1 auto; min-width:var(--size-15); height:var(--size-7); padding:0 var(--space-2-5); border:1px solid var(--color-border-lighter); border-radius:var(--radius-xs); background:var(--color-bg-primary); color:var(--color-text-primary); outline:none; font-size:var(--font-size-sm); }
.bp-address:focus,.bp-num:focus { border-color:var(--color-primary); }
.bp-address:hover:not(:focus) { border-color:var(--color-border-light); }
/* Fixed-size config bar: the whole thing is centred (margin:auto degrades to 0 in a narrow panel, so nothing is clipped on the left),
   separated from the toolbar by a background strip, with breathing space between control groups. */
.bp-sizebar { display:flex; align-items:center; min-height:var(--size-10); padding:0 var(--space-3); border-top:1px solid var(--color-border-lighter); background:var(--color-bg-muted); font-size:var(--font-size-xs); color:var(--color-text-tertiary); user-select:none; overflow-x:auto; }
.bp-sizebar-controls { display:flex; align-items:center; gap:var(--space-4); margin:0 auto; flex:0 0 auto; }
.bp-sizebar-group { display:flex; align-items:center; gap:var(--space-2); flex-shrink:0; }
.bp-sizebar-label { flex-shrink:0; }
.bp-x { flex-shrink:0; }
.bp-sizebar-sep { width:var(--size-0-25); height:var(--size-4); background:var(--color-border-light); flex-shrink:0; }
.bp-zoom-actual { color:var(--color-text-quaternary,#a8abb2); font-variant-numeric:tabular-nums; flex-shrink:0; }
/* Width follows the value itself: both `1280 × 800` and `fit panel` show in full and are no longer truncated to an ellipsis. */
.bp-select { width:var(--size-32); flex-shrink:0; }
.bp-select.bp-zoom { width:var(--size-25); }
/* Numeric box for a custom size: uses el-input-number (no stepper buttons), consistent with the settings page's numeric inputs;
   the inner wrapper is tightened one radius step more to line up with the menus and the address bar. */
.bp-num { width:var(--size-17-5); flex-shrink:0; }
:deep(.bp-num .el-input__wrapper) { padding:0 var(--space-1-5); border-radius:var(--radius-xs); }
:deep(.bp-num .el-input__inner) { text-align:center; font-size:var(--font-size-xs); }
/* el-select's inner wrapper: globally converged to 8px, tightened one more step here so small controls do not look too round. */
:deep(.bp-select .el-select__wrapper) { border-radius:var(--radius-xs); }
.bp-menu-icon { width:var(--size-4); height:var(--size-4); fill:none; stroke:currentColor; stroke-width:1.35; stroke-linecap:round; stroke-linejoin:round; margin-right:var(--space-2); }
.bp-menu-glyph { width:var(--size-4); height:var(--size-4); fill:currentColor; margin-right:var(--space-2); }
:global(.bp-more-menu) { min-width:var(--size-52); padding:var(--space-1); background:var(--color-bg-primary); border-color:var(--color-border-lighter); }
:global(.bp-more-menu .el-dropdown-menu__item) { min-height:var(--size-8); gap:0; border-radius:var(--radius-sm); color:var(--color-text-secondary); }
:global(.bp-more-menu .el-dropdown-menu__item:hover) { background:var(--color-bg-hover); color:var(--color-text-primary); }
:global(.bp-more-menu .el-dropdown-menu__item.is-current) { background:var(--color-bg-selected); color:var(--color-text-primary); }
.bp-status { position:relative; z-index:15; padding:var(--space-1-25) var(--space-2-5); background:var(--color-warning-bg,#fdf6ec); color:var(--color-warning,#b88230); font-size:var(--font-size-xs); }
.bp-status-action { display:flex; align-items:center; justify-content:space-between; gap:var(--space-2-5); }
.bp-status-action button { border:0; background:transparent; color:inherit; font:inherit; font-weight:600; cursor:pointer; }
.bp-viewport { position:relative; display:flex; flex:1 1 auto; min-width:0; min-height:0; overflow:hidden; background:var(--color-bg-primary); }
/* Only explicit zoom levels scroll the stage. Fit must not let stale stage bounds create
   scrollbars that consume the space used to calculate its next scale. */
.bp-viewport.is-fixed:not(.is-fit):not(.has-dns-failure) { overflow:auto; }
.is-running .bp-viewport { background:transparent; }
.bp-dns-page {
  position:absolute;
  inset:0;
  z-index:8;
  overflow:auto;
  padding:clamp(var(--space-4), 8%, var(--space-12));
  background:var(--color-bg-primary);
  color:var(--color-text-secondary);
  font-size:var(--font-size-sm);
  line-height:1.5;
  text-align:left;
  overflow-wrap:anywhere;
}
.bp-dns-page > div { max-width:32rem; }
.bp-dns-icon { font-size:var(--size-8); color:var(--color-text-tertiary); }
.bp-dns-page h2 { margin:var(--space-2) 0; color:var(--color-text-primary); font-size:var(--font-size-xl); }
.bp-dns-page p { margin:0; }
.bp-dns-page ul { margin:var(--space-3) 0; padding-inline-start:var(--space-5); }
.bp-dns-code { color:var(--color-text-tertiary); font-size:var(--font-size-xs); }
.bp-dns-retry {
  min-height:var(--size-8);
  margin-top:var(--space-4);
  padding:var(--space-1) var(--space-3);
  border:1px solid var(--color-border-light);
  border-radius:var(--radius-sm);
  background:var(--color-bg-primary);
  color:var(--color-text-primary);
  font:inherit;
  font-weight:600;
  cursor:pointer;
}
.bp-dns-retry:hover:not(:disabled) { background:var(--color-bg-hover); }
.bp-dns-retry:focus-visible { outline:2px solid var(--color-primary); outline-offset:2px; }
.bp-dns-retry:disabled { opacity:.6; cursor:default; }
.bp-stage { position:relative; flex:0 0 auto; width:100%; height:100%; margin:auto; overflow:hidden; }
/* Adaptive pages use the available slot directly, without intrinsic flex sizing. */
.bp-viewport:not(.is-fixed) .bp-stage { position:absolute; inset:0; width:auto; height:auto; margin:0; }
.bp-preparing,.bp-empty { position:absolute; inset:0; z-index:8; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:var(--space-1-75); padding:var(--space-6); text-align:center; background:var(--color-bg-primary); color:var(--color-text-tertiary); pointer-events:none; }
.bp-preparing strong { color:var(--color-text-secondary); font-size:var(--font-size-sm); }.bp-preparing span:last-child { font-size:var(--font-size-xs); }
.bp-spinner { width:var(--size-6); height:var(--size-6); border:2px solid var(--color-border-lighter); border-top-color:var(--color-primary); border-radius:50%; animation:bp-rotate .8s linear infinite; }
.bp-pick-layer { position:absolute; inset:0; z-index:10; cursor:crosshair; pointer-events:auto; outline:none; }
.bp-highlight { position:absolute; border:2px solid #409eff; background:rgba(64,158,255,.16); box-sizing:border-box; pointer-events:none; }
.bp-inspect-card { position:absolute; z-index:12; width:var(--size-65); max-height:55%; overflow-y:auto; padding:var(--space-2-5) var(--space-3); border:1px solid var(--color-border-lighter); border-radius:var(--radius-md); background:var(--color-bg-primary); box-shadow:var(--shadow-md); pointer-events:none; font-size:var(--font-size-xs); }
.bp-inspect-tip { margin-bottom:var(--space-1-5); color:var(--color-text-tertiary); }.bp-inspect-head { display:flex; align-items:center; gap:var(--space-1-5); }.bp-inspect-tag { color:#409eff; font-weight:600; }.bp-inspect-id { color:var(--color-text-secondary); }.bp-inspect-size { margin-left:auto; color:var(--color-text-quaternary,#a8abb2); }
.bp-inspect-classes,.bp-inspect-frame { margin-top:var(--space-1); color:var(--color-text-tertiary); word-break:break-all; font-family:monospace; }.bp-inspect-text { margin-top:var(--space-1); color:var(--color-text-secondary); line-height:1.5; }
.bp-inspect-styles { margin:var(--space-2) 0 0; display:grid; grid-template-columns:auto 1fr; gap:var(--space-0-5) var(--space-2); }.bp-inspect-styles dt { color:var(--color-text-quaternary,#a8abb2); }.bp-inspect-styles dd { margin:0; color:var(--color-text-secondary); font-family:monospace; word-break:break-all; }
.bp-annotation-card { position:absolute; z-index:13; width:min(20rem,calc(100% - 1rem)); max-height:75%; overflow:auto; padding:var(--space-3); border:1px solid var(--color-border-lighter); border-radius:var(--radius-md); background:var(--color-bg-primary); box-shadow:var(--shadow-md); font-size:var(--font-size-xs); }
.bp-annotation-title { color:var(--color-text-primary); font-weight:600; }.bp-annotation-source { margin-top:var(--space-1); color:var(--color-text-quaternary,#a8abb2); font-family:monospace; word-break:break-all; }.bp-annotation-preview { margin-top:var(--space-2); border:1px solid var(--color-border-lighter); border-radius:var(--radius-sm); overflow:hidden; background:var(--color-bg-muted); }.bp-annotation-preview img { display:block; width:100%; height:auto; max-height:10rem; object-fit:contain; }
.bp-annotation-comment { display:block; width:100%; min-height:4rem; margin-top:var(--space-2); padding:var(--space-2); border:1px solid var(--color-border-lighter); border-radius:var(--radius-sm); background:var(--color-bg-primary); color:var(--color-text-primary); box-sizing:border-box; resize:vertical; font:inherit; }.bp-annotation-comment:focus { border-color:var(--color-primary); outline:none; }.bp-annotation-status,.bp-annotation-error { margin:var(--space-1-5) 0 0; line-height:1.4; }.bp-annotation-status { color:var(--color-text-tertiary); }.bp-annotation-error { color:var(--el-color-danger,#f56c6c); }.bp-annotation-actions { display:flex; justify-content:flex-end; gap:var(--space-1-5); margin-top:var(--space-2-5); }.bp-annotation-actions button { min-height:var(--size-7); padding:0 var(--space-2); border:1px solid var(--color-border-light); border-radius:var(--radius-sm); background:transparent; color:var(--color-text-secondary); cursor:pointer; font:inherit; }.bp-annotation-actions button:hover:not(:disabled) { background:var(--color-bg-hover); }.bp-annotation-confirm { border-color:var(--color-primary) !important; background:var(--color-primary) !important; color:white !important; }.bp-annotation-actions button:disabled { opacity:.45; cursor:default; }
.bp-empty { z-index:7; }.bp-empty-badge { display:flex; align-items:center; justify-content:center; width:var(--size-14); height:var(--size-14); margin-bottom:var(--space-1-5); border-radius:50%; border:1px solid var(--color-border-lighter); color:var(--color-text-quaternary,#c0c4cc); font-size:1.625rem; }.bp-empty-title { margin:0; color:var(--color-text-secondary); font-size:var(--font-size-sm); font-weight:600; }.bp-empty-desc { margin:0; font-size:var(--font-size-xs); }
:deep(.is-loading) { animation:bp-rotate .9s linear infinite; } @keyframes bp-rotate { to { transform:rotate(360deg); } }
</style>
