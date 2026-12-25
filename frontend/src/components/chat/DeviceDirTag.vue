<template>
  <!-- A working directory shown as "device tag + path": the device tag carries the type icon and the
       display name, the path keeps the rest. The input may be a device locator
       (`file://<device_id>/<abs path>`, the form the process directory stores), or a bare absolute
       path (Bash card argument form) — then the caller's `deviceId` supplies the device. -->
  <span v-if="path" class="device-dir">
    <span class="device-dir-tag" :title="deviceTitle">
      <DeviceTypeIcon :type="device?.type" />
      <span class="device-dir-tag-name">{{ deviceName }}</span>
    </span>
    <code class="device-dir-path">{{ path }}</code>
  </span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import DeviceTypeIcon from "../common/DeviceTypeIcon.vue";
import { deviceDisplayName } from "../../utils/deviceDisplay";

export interface DeviceDirDevice {
  device_id?: string;
  id?: string;
  name?: string | null;
  type?: string;
}

const props = withDefaults(defineProps<{
  /** Working directory: a device locator (`file://<device_id>/<abs path>`) or a bare absolute path. */
  cwd: string;
  /** Device catalog for name/type lookup. */
  devices?: DeviceDirDevice[];
  /** Device to use when `cwd` is a bare path without a locator prefix. */
  deviceId?: string;
}>(), { devices: () => [], deviceId: "" });

const parsed = computed(() => {
  const raw = (props.cwd || "").trim();
  const match = /^file:\/\/([^/]+)(\/.*)?$/.exec(raw);
  if (match) {
    let path = match[2] ?? "/";
    try { path = decodeURIComponent(path); } catch { /* keep the raw path on invalid escapes */ }
    return { deviceId: match[1], path };
  }
  return { deviceId: props.deviceId, path: raw };
});

const path = computed(() => parsed.value.path);
const device = computed(() => {
  const id = parsed.value.deviceId;
  return props.devices.find(item => (item.device_id ?? item.id) === id);
});
const deviceName = computed(() => {
  const id = parsed.value.deviceId;
  return deviceDisplayName(device.value, id) || id;
});
const deviceTitle = computed(() => {
  const id = parsed.value.deviceId;
  return deviceName.value && deviceName.value !== id ? `${deviceName.value} · ${id}` : id;
});
</script>

<style scoped>
/* Inline flow, not a flex row: the device tag and the path are laid out as running text. The
   path starts right after the tag when it fits on that line; as soon as it has to wrap, every
   wrapped line starts from the beginning of the line (the full row width) instead of staying in
   a narrow strip to the right of the tag. */
.device-dir {
  display: inline;
  min-width: 0;
}
.device-dir-tag {
  display: inline-flex;
  align-items: center;
  gap: var(--space-0-75);
  margin-right: var(--space-1-5);
  padding: 0 var(--space-1-25);
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-subtle);
  background: var(--color-bg-tertiary);
  color: var(--color-text-secondary);
  font-size: var(--font-size-xxs);
  height: 18px;
  white-space: nowrap;
  vertical-align: top;
}
.device-dir-tag :deep(.device-type-icon) { width: 12px; height: 12px; color: var(--color-text-tertiary); }
.device-dir-tag-name { max-width: 160px; overflow: hidden; text-overflow: ellipsis; }
.device-dir-path {
  font-family: var(--font-mono, "SF Mono", Menlo, Consolas, monospace);
  color: var(--color-text-secondary);
  /* Paths contain no spaces, and "/" is not a browser break point, so `overflow-wrap: normal`
     overflows as soon as one segment is wider than the line. `anywhere` keeps the natural break
     points ("-") and breaks inside a segment only when that segment alone cannot fit a line. */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: normal;
}
</style>
