import { t } from '../composables/useLocale';

/** Display metadata only: never replace the connection's persisted name or routing identity. */
export function engineDisplayName(connection?: { kind?: string; name?: string | null } | null, fallback = ''): string {
  if (!connection) return fallback;
  const { kind, name } = connection;
  if (kind === 'builtin_local' && (name === '本地引擎' || name?.toLowerCase() === 'local engine')) {
    return t('engines.localName');
  }
  return name || fallback;
}
