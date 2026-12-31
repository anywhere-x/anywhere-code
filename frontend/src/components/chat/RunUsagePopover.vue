<template>
  <button
    ref="anchor"
    type="button"
    class="run-action"
    :aria-label="$t('chat.usage.run')"
    :aria-expanded="open"
    :aria-controls="open ? cardId : undefined"
    @mouseenter="show"
    @mouseleave="leave"
    @focus="show"
    @blur="close"
    @click.stop="toggle"
    v-html="iconSvg('dots_horizontal', 16)"
  />
  <Teleport to="body">
    <section
      v-if="open"
      :id="cardId"
      ref="panelEl"
      class="usage-card"
      :style="style"
      :aria-label="$t('chat.usage.run')"
      @mouseenter="show"
      @mouseleave="leave"
      @mousedown.prevent
    >
      <dl>
        <div>
          <dt><span v-html="iconSvg('upload')" />{{ $t("chat.usage.input") }}</dt>
          <dd>{{ tokens(usage.promptTokens) }}</dd>
        </div>
        <div>
          <dt><span v-html="iconSvg('download')" />{{ $t("chat.usage.output") }}</dt>
          <dd>{{ tokens(usage.completionTokens) }}</dd>
        </div>
        <div>
          <dt><span v-html="iconSvg('database')" />{{ $t("chat.usage.cacheRate") }}</dt>
          <dd>{{ formatHitRate(usage.cacheHitRate) }}</dd>
        </div>
      </dl>
      <p>{{ $t("chat.usage.cacheExplanation") }}</p>
    </section>
  </Teleport>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import { iconSvg } from "../../icons/svg";
import { formatHitRate, type UsageTotalsView } from "../../services/timeline/usage";
import { formatTokens } from "./contextWindowRing";
import { useFloatingPopover } from "./useFloatingPopover";

defineProps<{ usage: UsageTotalsView }>();
const tokens = (value: number | null) => value === null ? "—" : formatTokens(value);
const cardId = "run-usage-" + crypto.randomUUID();
const anchor = ref<HTMLButtonElement | null>(null);
const open = ref(false);
const { panelEl, style } = useFloatingPopover({
  anchor, open: () => open.value, enabled: () => true, placement: "below",
});

let pinned = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function show() {
  clearTimeout(timer);
  open.value = true;
}
function close() {
  clearTimeout(timer);
  open.value = false;
  pinned = false;
}
function toggle() {
  if (pinned) return close();
  pinned = true;
  show();
}
function leave() {
  clearTimeout(timer);
  if (!pinned) timer = setTimeout(close, 150);
}
function outside(event: PointerEvent) {
  const path = event.composedPath();
  if (anchor.value && path.includes(anchor.value)) return;
  if (panelEl.value && path.includes(panelEl.value)) return;
  close();
}
function escape(event: KeyboardEvent) {
  if (event.key === "Escape") {
    event.stopPropagation();
    close();
  }
}
watch(open, (visible, _, onCleanup) => {
  if (!visible) return;
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("keydown", escape, true);
  onCleanup(() => {
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", escape, true);
  });
});
onBeforeUnmount(() => clearTimeout(timer));
</script>

<style scoped>
.usage-card {
  position: fixed;
  z-index: 3100;
  width: min(228px, calc(100vw - 24px));
  box-sizing: border-box;
  padding: var(--space-3);
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-medium);
  box-shadow: 0 8px 22px rgb(0 0 0 / 12%);
  font-size: var(--font-size-sm);
  color: var(--color-text-secondary);
}
dl, dd { margin: 0; }
dl { display: grid; gap: var(--space-2); }
dl > div, dt, dt span { display: flex; align-items: center; }
dl > div { justify-content: space-between; }
dt { gap: var(--space-1-5); }
dd {
  color: var(--color-text-primary);
  font-variant-numeric: tabular-nums;
  font-weight: 500;
}
p {
  margin: var(--space-2) 0 0;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  line-height: 1.5;
  text-wrap: balance;
}
</style>
