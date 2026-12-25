<template>
  <!-- Thinking entry: structure and class names mirror MessageTimeline's think-block (styles in
       MessageTimeline.css). Collapsed by default to a one-line preview; clicking the header
       expands the body. -->
  <LoadingStatus v-if="drafting" :label="t('utils.thinking.drafting')" />
  <div v-else class="msg ai-msg">
    <div class="think-block" :class="{ streaming }">
      <div class="think-header" @click="expanded = !expanded">
        <span class="think-label">
          <ChatIcon class="think-icon" name="think" />
          <span v-scan="streaming">{{ label }}</span>
        </span>
        <span class="think-toggle" :class="{ expanded }">
          <span class="think-toggle-dot" aria-hidden="true">·</span>
          <ChatIcon class="think-toggle-icon" name="arrow-right" />
        </span>
        <!-- Timer only on the expanded row, right of the toggle arrow: the collapsed label stays
             a clean four-character word (brief / deep / thinking) with no clock next to it. -->
        <span v-if="expanded && elapsedText" class="think-timer">
          {{ t("utils.thinking.elapsedPrefix") }} {{ elapsedText }}
        </span>
        <ThinkPreviewLine v-if="!expanded" :text="text" :smooth="streaming" />
      </div>
      <div v-if="expanded || streaming" v-show="expanded" class="think-body">
        <ThinkContent :active="expanded" :streaming="streaming" @scroll-state="onScrollState">
          <MarkdownRenderer :content="text" :smooth="streaming" plain />
        </ThinkContent>
        <!-- Scroll-shadow masks: rendered only while the body actually overflows, and each
             direction only while that edge still has hidden content. A short/single-line body
             shows no mask at all — the old always-on pair stacked 2×22px of gradient over a
             ~30px line (on top of the body's own opacity 0.55) and made it nearly invisible.
             While streaming, the pin keeps atBottom true, so the bottom mask stays hidden and
             the freshly appended line reads clearly. -->
        <div v-if="overflowing && !atTop" class="think-fade think-fade--top" aria-hidden="true"></div>
        <div v-if="overflowing && !atBottom" class="think-fade think-fade--bottom" aria-hidden="true"></div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";

import { useThinkTimer } from "../../composables/useThinkTimer";
import ChatIcon from "./ChatIcon.vue";
import LoadingStatus from "./LoadingStatus.vue";
import { thinkingStatusLabel } from "../../utils/thinkingStatus";
import MarkdownRenderer from "./MarkdownRenderer.vue";
import ThinkContent from "./ThinkContent.vue";
import ThinkPreviewLine from "./ThinkPreviewLine.vue";
import { t } from "../../composables/useLocale";

const props = defineProps<{
  drafting?: true;
  text: string;
  streaming: boolean;
  /** Start instant of the live thinking (millisecond timestamp), used to run the clock while streaming. */
  startedAt?: number;
  /** Elapsed time of a finished thinking block. */
  durationMs?: number | null;
}>();

const expanded = ref(false);
/** Scroll-edge mirror reported by ThinkContent; the fade masks render only against real overflow. */
const overflowing = ref(false);
const atTop = ref(true);
const atBottom = ref(true);
const onScrollState = (state: { overflowing: boolean; atTop: boolean; atBottom: boolean }): void => {
  overflowing.value = state.overflowing;
  atTop.value = state.atTop;
  atBottom.value = state.atBottom;
};

const { thinkElapsed, thinkElapsedMs } = useThinkTimer();

const timing = computed(() => ({
  streaming: props.streaming,
  startedAt: props.startedAt ?? 0,
  ...(typeof props.durationMs === "number" ? { durationMs: props.durationMs } : {}),
}));
const label = computed(() => thinkingStatusLabel({ streaming: props.streaming }, thinkElapsedMs(timing.value)));
/** The timer rides on the right in every state (brief and deep, streaming included); 1s floor inside. */
const elapsedText = computed(() => thinkElapsed(timing.value));
</script>
