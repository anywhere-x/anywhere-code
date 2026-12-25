import { t } from '../composables/useLocale';

/** A file read's producer code is authoritative; raw messages never select error categories. */
export function fileReadErrorMessage(error: unknown): string {
  const source = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : undefined;
  switch (source?.code) {
    case 'PATH_NOT_FOUND': return t('workspace.fileBrowser.error.notFound');
    case 'PERMISSION_DENIED': return t('workspace.fileBrowser.error.permissionDenied');
    case 'NOT_A_FILE': return t('workspace.fileBrowser.error.notAFile');
    case 'NOT_A_DIRECTORY': return t('workspace.fileBrowser.error.notADirectory');
    // A device-level failure is not a property of the file. The file read and the directory load deliberately share one
    // list and one copy, so the two paths never disagree about why the same device could not be reached.
    case 'DEVICE_NOT_AVAILABLE':
    case 'DEVICE_UNAVAILABLE':
    case 'SSH_DEVICE_DISCONNECTED':
    case 'SSH_DEVICE_NOT_INSTALLED':
    case 'ENGINE_UNAVAILABLE':
      return t('workspace.fileBrowser.error.deviceUnavailable');
    case 'DEVICE_PROTOCOL_INCOMPATIBLE':
    case 'DEVICE_PROTOCOL_TOO_OLD': return t('settings.devices.protocolIncompatible');
  }
  return typeof source?.message === 'string' ? source.message : String(error);
}

/** A directory load can fail for device-level reasons the UI already shows a status dot for;
 *  those belong next to the device instead of a global toast. Producer codes stay authoritative. */
export function dirLoadErrorMessage(error: unknown): string {
  const source = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : undefined;
  switch (source?.code) {
    case 'DEVICE_NOT_AVAILABLE':
    case 'DEVICE_UNAVAILABLE':
    case 'SSH_DEVICE_DISCONNECTED':
    case 'SSH_DEVICE_NOT_INSTALLED':
    case 'ENGINE_UNAVAILABLE':
      return t('workspace.fileBrowser.error.deviceUnavailable');
    case 'PATH_NOT_FOUND': return t('workspace.fileBrowser.error.dirNotFound');
    case 'PERMISSION_DENIED': return t('workspace.fileBrowser.error.permissionDenied');
    case 'DEVICE_PROTOCOL_INCOMPATIBLE':
    case 'DEVICE_PROTOCOL_TOO_OLD': return t('settings.devices.protocolIncompatible');
  }
  return typeof source?.message === 'string' ? source.message : String(error);
}

/** Device-level failures the tree renders as an offline device instead of a generic load error. */
export function isDeviceLevelLoadError(error: unknown): boolean {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return code === 'DEVICE_NOT_AVAILABLE' || code === 'DEVICE_UNAVAILABLE'
    || code === 'SSH_DEVICE_DISCONNECTED' || code === 'SSH_DEVICE_NOT_INSTALLED'
    || code === 'ENGINE_UNAVAILABLE';
}
