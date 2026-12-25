<template>
  <div class="session-item" :class="{ active, running: active && streaming, 'title-scroll-enabled': titleScrollEnabled }"
    @pointerenter="onPointerEnter" @pointerleave="onPointerEnd" @pointercancel="onPointerEnd"
    @focusin="focused = true" @focusout="onFocusOut">
    <button type="button" class="session-select" :aria-describedby="engineDescriptionId" :aria-current="active ? 'page' : undefined"
      @focus="focusEngineDetails" @blur="blurEngineDetails" @click="selectSession">
      <span ref="engineMark" class="session-engine-mark" @pointerenter="hoverEngineIcon" @pointerleave="leaveEngineDetails" @pointercancel="dismissEngineDetails">
        <EngineRunIcon :kind="connection?.kind" :color="engineColor" :status="runState" :unread="unreadResult" />
      </span>
      <span ref="titleViewport" class="session-title"><span ref="titleTrack" class="session-title-track">{{ fullTitle }}</span></span>
      <span v-if="projectLabel" class="session-project-label" :title="projectLabel">{{ projectLabel }}</span>
      <LegacySessionNotice v-if="session.binding_state === 'legacy_unresolved'" class="session-legacy-notice" />
      <span v-else-if="attention" class="session-attention" :title="statusTitle">{{ attention }}</span>
      <span v-else class="session-time">{{ time }}</span>
    </button>
    <span :id="engineDescriptionId" hidden>{{ engineDescription }}</span>
    <ElTooltip v-if="detailsSource && engineMark" virtual-triggering :reference-el="engineMark" :visible="true"
      :append-to="detailsHost" :persistent="false" :show-arrow="false" :offset="8" :boundaries-padding="12" effect="light"
      :placement="detailsHost || detailsSource === 'keyboard' ? 'bottom-start' : 'right-start'"
      :fallback-placements="['bottom-start', 'top-start']"
      popper-class="session-engine-tooltip" transition="none">
      <template #content>
        <div class="session-engine-details" tabindex="-1" @pointerenter="cancelDetailsTimer" @pointerleave="leaveEngineDetails">
          <span v-if="detailsSource === 'keyboard'" class="engine-detail-session" tabindex="-1">{{ fullTitle }}</span>
          <strong class="engine-detail-name">{{ engineDetails.name }}</strong>
          <span v-if="engineDetails.hint" class="engine-detail-hint">{{ engineDetails.hint }}</span>
          <code v-if="engineDetails.endpoint" class="engine-detail-endpoint" dir="ltr">{{ engineDetails.endpoint }}</code>
        </div>
      </template>
    </ElTooltip>
    <div ref="titleActions" class="session-actions" @click.stop>
      <button type="button" class="action-btn" :title="t(session.pinned ? 'sidebar.unpin' : 'sidebar.pin')"
        :aria-label="`${t(session.pinned ? 'sidebar.unpin' : 'sidebar.pin')} · ${session.title || t('sidebar.untitledSession')}`"
        :aria-pressed="Boolean(session.pinned)" :disabled="pinPending" @click.stop="pin">
        <el-icon><Top /></el-icon>
      </button>
      <button type="button" class="action-btn" :title="t('sidebar.rename')"
        :aria-label="`${t('sidebar.rename')} · ${session.title || t('sidebar.untitledSession')}`" @click.stop="emit('rename')">
        <el-icon><Edit /></el-icon>
      </button>
      <button type="button" class="action-btn" :title="t('sidebar.archive')"
        :aria-label="`${t('sidebar.archive')} · ${session.title || t('sidebar.untitledSession')}`" :disabled="archivePending" @click.stop="!archivePending && emit('archive')">
        <el-icon><FolderRemove /></el-icon>
      </button>
    </div>
  </div>
</template>

<script lang="ts">
// The sidebar can keep keyboard focus on one row while the pointer moves to another.
let dismissOpenEngineDetails: (() => void) | undefined;
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { ElTooltip } from 'element-plus/es/components/index.mjs';
import { createSessionTitleScroll } from './sessionTitleScroll';
import { Edit, FolderRemove, Top } from '../../icons/element';
import type { SessionItem } from '../../api';
import { sessionEngineConnection } from '../../caches/sessionMetadata';
import { t } from '../../composables/useLocale';
import { engineIconColor } from '../../stores/engineAppearance';
import { engineDisplayName } from '../../utils/engineDisplay';
import { sessionRunIconState } from '../../utils/sessionStatus';
import EngineRunIcon from '../common/EngineRunIcon.vue';
import LegacySessionNotice from '../common/LegacySessionNotice.vue';

const props = defineProps<{ session: SessionItem; active: boolean; streaming: boolean; pinPending: boolean; archivePending?: boolean; statusTitle: string; attention: string; time: string; projectLabel?: string }>();
const emit = defineEmits<{ select: []; pin: []; rename: []; archive: [] }>();
const fullTitle = computed(() => props.session.title || t('sidebar.untitledSession'));
const connection = computed(() => sessionEngineConnection(props.session));
const engineColor = computed(() => engineIconColor(connection.value));
const runState = computed(() => sessionRunIconState(props.session));
const unreadResult = computed(() => Boolean(props.session.unread));
const engineDetails = computed(() => {
  const engine = connection.value;
  if (!engine) {
    const legacy = props.session.binding_state === 'legacy_unresolved';
    return {
      name: t('sidebar.engineUnknown'),
      hint: t(legacy ? 'sidebar.engineDetail.unbound' : 'sidebar.engineDetail.unavailable'),
      endpoint: '',
    };
  }
  const remote = engine.kind === 'manual_remote';
  const name = engineDisplayName(engine, t(remote ? 'engines.kindRemote' : 'engines.localName'));
  const hint = t(remote ? 'engines.kindRemote' : 'engines.runsOnThisComputer');
  return { name, hint: hint === name ? '' : hint, endpoint: remote && engine.state === 'active' ? engine.endpoint : '' };
});
const engineDescription = computed(() => Object.values(engineDetails.value).filter(Boolean).join(' · '));
const engineDescriptionId = useId();
const engineMark = ref<HTMLElement>();
const detailsHost = computed(() => engineMark.value?.closest<HTMLElement>('.sidebar-flyout') ?? undefined);
const detailsSource = ref<'pointer' | 'keyboard' | null>(null);
let detailsTimer: ReturnType<typeof setTimeout> | undefined;
const titleViewport = ref<HTMLElement>();
const titleTrack = ref<HTMLElement>();
const titleActions = ref<HTMLElement>();
const hovered = ref(false);
const focused = ref(false);
const actionsVisible = computed(() => hovered.value || focused.value);
const titleScrollEnabled = computed(() => props.active || hovered.value);
let titleScroll: ReturnType<typeof createSessionTitleScroll> | undefined;

function cancelDetailsTimer() {
  clearTimeout(detailsTimer);
}
function dismissEngineDetails() {
  cancelDetailsTimer();
  detailsSource.value = null;
  if (dismissOpenEngineDetails !== dismissEngineDetails) return;
  dismissOpenEngineDetails = undefined;
  engineMark.value?.ownerDocument.defaultView?.removeEventListener('blur', dismissEngineDetails);
}
function claimEngineDetails() {
  if (dismissOpenEngineDetails === dismissEngineDetails) return;
  dismissOpenEngineDetails?.();
  dismissOpenEngineDetails = dismissEngineDetails;
  engineMark.value?.ownerDocument.defaultView?.addEventListener('blur', dismissEngineDetails);
}
function hoverEngineIcon(event: PointerEvent) {
  if (event.pointerType !== 'mouse') return;
  claimEngineDetails();
  cancelDetailsTimer();
  if (!detailsSource.value) detailsTimer = setTimeout(() => { detailsSource.value = 'pointer'; }, 220);
}
function leaveEngineDetails() {
  if (detailsSource.value === 'keyboard') return;
  cancelDetailsTimer();
  if (detailsSource.value) detailsTimer = setTimeout(dismissEngineDetails, 150);
  else dismissEngineDetails();
}
function focusEngineDetails(event: FocusEvent) {
  if (!(event.currentTarget as HTMLElement).matches(':focus-visible')) return;
  claimEngineDetails();
  cancelDetailsTimer();
  detailsSource.value = 'keyboard';
}
function blurEngineDetails() {
  if (detailsSource.value === 'keyboard') dismissEngineDetails();
}
function selectSession() {
  dismissEngineDetails();
  emit('select');
}
watch(() => Boolean(detailsSource.value), (open, _previous, onCleanup) => {
  const mark = engineMark.value;
  if (!open || !mark) return;
  const doc = mark.ownerDocument;
  const onKeydown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    if (detailsSource.value === 'keyboard' && event.target === mark.parentElement) {
      event.preventDefault();
      event.stopPropagation();
    }
    dismissEngineDetails();
  };
  const onScroll = (event: Event) => {
    if (detailsSource.value === 'pointer' && event.target instanceof Node && event.target.contains(mark)) {
      dismissEngineDetails();
    }
  };
  doc.addEventListener('keydown', onKeydown, true);
  doc.addEventListener('scroll', onScroll, true);
  onCleanup(() => {
    doc.removeEventListener('keydown', onKeydown, true);
    doc.removeEventListener('scroll', onScroll, true);
  });
});

function onPointerEnter(event: PointerEvent) {
  if (event.pointerType === 'mouse') hovered.value = true;
}
function onPointerEnd(event: PointerEvent) {
  if (event.pointerType === 'mouse') hovered.value = false;
}
function onFocusOut(event: FocusEvent) {
  const row = event.currentTarget as HTMLElement;
  focused.value = event.relatedTarget instanceof Node && row.contains(event.relatedTarget);
}
onMounted(() => {
  // Custom renderers have no DOM/document; browser measurements belong here.
  if (!titleViewport.value?.ownerDocument || !titleTrack.value || !titleActions.value) return;
  titleScroll = createSessionTitleScroll(titleViewport.value, titleTrack.value, titleActions.value);
  titleScroll.update(titleScrollEnabled.value, fullTitle.value, actionsVisible.value);
});
watch([titleScrollEnabled, fullTitle, actionsVisible], () => {
  titleScroll?.update(titleScrollEnabled.value, fullTitle.value, actionsVisible.value);
}, { flush: 'post' });
onBeforeUnmount(() => {
  dismissEngineDetails();
  titleScroll?.destroy();
});
function pin() {
  if (!props.pinPending) emit('pin');
}
</script>

<style scoped>
.session-item { --session-action-bg: var(--color-sidebar-item-hover); position: relative; display: flex; align-items: center; min-width: 0; height: 34px; border-radius: 8px; padding: 0 4px 0 10px; gap: 2px; }
.session-item:hover, .session-item:focus-within { background: var(--color-sidebar-item-hover); }
.session-item.active { --session-action-bg: var(--color-sidebar-item-active); background: var(--color-sidebar-item-active); }
.session-select { display: flex; flex: 1; align-items: center; min-width: 0; gap: var(--space-1-5); height: 100%; padding: 0; border: 0; background: transparent; color: var(--color-text-primary); cursor: pointer; text-align: left; font: inherit; }
.session-engine-mark { display: inline-flex; flex: none; align-items: center; font-size: var(--size-4-5); }
.session-title { flex: 1; min-width: min(50%, 7ch); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--font-size-sm); }
.session-title-track { display: inline-block; white-space: nowrap; width: max-content; max-width: 100%; overflow: hidden; text-overflow: ellipsis; vertical-align: top; }
.title-scroll-enabled .session-title-track { max-width: none; }
:global(.session-engine-tooltip.el-popper.is-light) {
  max-inline-size: min(var(--size-65), calc(100vw - var(--size-6)));
  padding: 0;
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-sm);
  background: var(--color-bg-primary);
  color: var(--color-text-primary);
  box-shadow: var(--shadow-lg);
}
:global(.sidebar-flyout .session-engine-tooltip.el-popper.is-light) {
  max-inline-size: min(var(--size-65), calc(var(--sidebar-width) - var(--size-6)), calc(100vw - var(--size-6)));
}
:global(.session-engine-tooltip[data-popper-reference-hidden="true"]) { visibility: hidden; pointer-events: none; }
.session-engine-details {
  display: grid;
  gap: var(--space-1);
  max-block-size: calc(100dvh - var(--size-8));
  padding: var(--space-2) var(--space-3);
  line-height: var(--line-height-tight);
  font-size: var(--font-size-xs);
  overflow: auto;
  overflow-wrap: anywhere;
}
.engine-detail-session {
  max-block-size: min(7em, 28dvh);
  overflow-y: auto;
  padding-bottom: var(--space-1-5);
  margin-bottom: var(--space-0-5);
  border-bottom: 1px solid var(--color-border-lighter);
}
.engine-detail-name { font-size: var(--font-size-sm); font-weight: 600; }
.engine-detail-hint, .engine-detail-endpoint { color: var(--color-text-secondary); }
.engine-detail-endpoint { font: inherit; font-family: var(--font-mono); unicode-bidi: isolate; }
.active .session-title { font-weight: 600; }
.running .session-title { color: var(--color-primary); }
.session-time, .session-project-label, .session-attention, .session-legacy-notice { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.session-time, .session-project-label { max-width: 70px; font-size: var(--font-size-xxs); color: var(--color-text-tertiary); }
.session-attention, .session-legacy-notice { max-width: 45%; }
.session-attention { font-size: var(--font-size-xxs); color: color-mix(in srgb, var(--color-warning) 45%, var(--color-text-primary)); }
.action-btn { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border: 0; border-radius: 6px; background: transparent; color: var(--color-text-tertiary); cursor: pointer; }
.session-actions { position: absolute; z-index: 1; right: 4px; top: 50%; transform: translateY(-50%); display: inline-flex; align-items: center; gap: 2px; padding: 1px 2px; border-radius: 6px; background: var(--session-action-bg); opacity: 0; pointer-events: none; }
.session-actions::before { content: ''; position: absolute; top: 0; bottom: 0; right: 100%; width: 18px; background: linear-gradient(to right, transparent, var(--session-action-bg)); pointer-events: none; }
.session-item:hover .session-actions, .session-item:focus-within .session-actions { opacity: 1; pointer-events: auto; }
.action-btn:hover { background: var(--color-bg-hover); color: var(--color-text-primary); }
.action-btn:disabled { opacity: .5; cursor: wait; }
button:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 1px; }
@media (hover: none) { .session-actions { opacity: 1; pointer-events: auto; } }
@media (prefers-reduced-motion: reduce) { .title-scroll-enabled .session-title-track { max-width: 100%; } }
</style>
