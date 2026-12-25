<template>
  <svg
    class="device-type-icon"
    :class="`device-type-icon-${kind}`"
    :viewBox="data.viewBox"
    xmlns="http://www.w3.org/2000/svg"
    :fill="data.fill"
    :title="label"
    aria-hidden="true"
    v-html="data.innerHtml"
  />
</template>

<script setup lang="ts">
import { computed } from "vue";
import localRaw from "../../assets/icons/ui/product-device-local.svg?raw";
import cloudRaw from "../../assets/icons/ui/product-device-cloud.svg?raw";
import fallbackRaw from "../../assets/icons/ui/product-device-fallback.svg?raw";
import {
  deviceTypeIconLabel,
  resolveDeviceTypeIconKey,
  type DeviceTypeIconKey,
} from "../../utils/deviceTypeIcon";

const props = defineProps<{
  type?: string | null;
}>();

const iconType = computed(() => props.type?.trim().toLowerCase() === "ws" ? "cloud" : props.type);
const kind = computed(() => resolveDeviceTypeIconKey(iconType.value));
const label = computed(() => deviceTypeIconLabel(iconType.value));

interface SvgData { viewBox: string; innerHtml: string; fill: string }

const RAWS: Record<DeviceTypeIconKey, string> = {
  local: localRaw,
  cloud: cloudRaw,
  fallback: fallbackRaw,
};

function parseSvg(raw: string): SvgData {
  const match = raw.match(/<svg[^>]*>([\s\S]*)<\/svg>/);
  const viewBoxMatch = raw.match(/viewBox="([^"]+)"/);
  const fillMatch = raw.match(/<svg[^>]*\sfill="([^"]+)"/);
  return {
    viewBox: viewBoxMatch?.[1] ?? "0 0 1024 1024",
    innerHtml: match?.[1]?.trim() ?? "",
    fill: fillMatch?.[1] ?? "none",
  };
}

const data = computed(() => parseSvg(RAWS[kind.value]));
</script>

<style scoped>
.device-type-icon {
  display: inline-block;
  width: 1em;
  height: 1em;
  vertical-align: middle;
  flex-shrink: 0;
}
</style>
