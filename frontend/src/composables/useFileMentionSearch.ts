import { onScopeDispose, ref, shallowRef, watch } from 'vue';
import { files } from '../api';
import type { FileSearchItem } from '../../../contracts/file-search';
import { captureEngineView, engineDirectory, onEngineSelectionChange } from '../services/engineSelection';
import { onUserScopeReset, userScopeVersion } from '../utils/userScope';
import { t } from './useLocale';

export interface FileMentionContext { deviceId?: string; workspace?: string; sessionId?: string; disabled?: boolean }
export function useFileMentionSearch(getContext: () => FileMentionContext) {
  const visible = ref(false), loading = ref(false), error = ref(''), incomplete = ref(false), query = ref('');
  const mode = ref<'categories' | 'files'>('categories');
  const items = shallowRef<FileSearchItem[]>([]);
  const hasDirectoryErrors = ref(false), index = ref(0), retryable = ref(false);
  let generation = 0, resultGeneration = -1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let resultIdentity = '', panelIdentity = '';
  let panelDirectory = engineDirectory.value;
  const identity = () => {
    let engine: ReturnType<typeof captureEngineView>;
    try { engine = captureEngineView(); } catch { /* No available engine in this view. */ }
    return JSON.stringify([userScopeVersion(), engine, getContext()]);
  };
  const isCurrent = () => visible.value && panelDirectory === engineDirectory.value && panelIdentity === identity();
  function invalidate() {
    generation++; resultGeneration = -1;
    if (timer) clearTimeout(timer);
    timer = undefined; controller?.abort(); controller = undefined;
    items.value = []; index.value = 0; loading.value = false; error.value = ''; incomplete.value = false; hasDirectoryErrors.value = false; retryable.value = false;
  }
  function close() { invalidate(); visible.value = false; }
  function openCategories() {
    if (visible.value && mode.value === 'categories' && isCurrent()) return;
    invalidate(); query.value = ''; mode.value = 'categories';
    visible.value = !getContext().disabled;
    panelIdentity = identity(); panelDirectory = engineDirectory.value;
  }
  function open(nextQuery: string, force = false) {
    if (!force && visible.value && mode.value === 'files' && query.value === nextQuery) return;
    invalidate(); query.value = nextQuery; mode.value = 'files';
    const context = getContext();
    if (context.disabled) { visible.value = false; return; }
    visible.value = true;
    panelIdentity = identity(); panelDirectory = engineDirectory.value;
    const workspace = context.workspace ?? '';
    if (!context.deviceId?.trim() || !workspace.trim()) { error.value = t('chat.fileMention.chooseWorkspace'); return; }
    if (workspace === '/' || /^[A-Za-z]:[\\/]?$/.test(workspace) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+[\\/]?$/.test(workspace)) { error.value = t('chat.fileMention.specificWorkspace'); return; }
    if (nextQuery.length > 256) { error.value = t('chat.fileMention.shortenQuery'); return; }
    const requestGeneration = generation, requestIdentity = identity();
    const current = () => generation === requestGeneration && isCurrent() && identity() === requestIdentity;
    loading.value = true;
    const run = async () => {
      timer = undefined;
      if (!current()) return;
      const request = new AbortController(); controller = request;
      try {
        const result = await files.search({ deviceId: context.deviceId!, workspace, query: nextQuery }, request.signal);
        if (!current() || request.signal.aborted) return;
        items.value = result.items; incomplete.value = result.incomplete; hasDirectoryErrors.value = result.errors.length > 0;
        resultGeneration = requestGeneration; resultIdentity = requestIdentity;
      } catch (cause) {
        if (!current() || request.signal.aborted) return;
        error.value = cause instanceof Error ? cause.message : String(cause); retryable.value = true;
      } finally {
        if (current() && !request.signal.aborted) { loading.value = false; controller = undefined; }
      }
    };
    if (nextQuery) timer = setTimeout(() => { void run(); }, 120);
    else void run();
  }
  function canSelect(item: FileSearchItem) {
    return isCurrent() && !loading.value && !getContext().disabled && resultGeneration === generation && resultIdentity === identity() && items.value.includes(item);
  }
  const retry = () => { if (isCurrent()) open(query.value, true); else close(); };
  const stopContext = watch(identity, close, { flush: 'sync' });
  const stopDirectory = watch(engineDirectory, close, { flush: 'sync' });
  const stopUser = onUserScopeReset(close), stopEngine = onEngineSelectionChange(close);
  onScopeDispose(() => { close(); stopContext(); stopDirectory(); stopUser(); stopEngine(); });
  return { visible, mode, loading, error, incomplete, hasDirectoryErrors, items, index, query, retryable, openCategories, open, retry, close, canSelect, isCurrent };
}
