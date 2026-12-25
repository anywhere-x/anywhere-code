import { t } from '../composables/useLocale';

export interface DeviceDisplaySource {
  device_id?: string;
  /** Session device selectors use id instead of device_id. */
  id?: string;
  name?: string | null;
  description?: string | null;
  managed_by?: string;
}

function isBuiltinLocal(device: DeviceDisplaySource): boolean {
  return (device.device_id ?? device.id) === 'local' || device.managed_by === 'builtin';
}

/** Localize only the intrinsic default label; device names remain raw facts everywhere else. */
export function deviceDisplayName(device?: DeviceDisplaySource | null, fallback = ''): string {
  if (!device) return fallback;
  if (isBuiltinLocal(device) && device.name === 'Local device') return t('utils.deviceType.local');
  return device.name || fallback || device.device_id || device.id || '';
}

/** A custom description is user content even when it belongs to the built-in device. */
export function deviceDisplayDescription(device?: DeviceDisplaySource | null): string {
  if (!device) return '';
  if (isBuiltinLocal(device) && device.description === 'Built-in local file and execution environment') {
    return t('utils.deviceDisplay.localDescription');
  }
  return device.description || '';
}
