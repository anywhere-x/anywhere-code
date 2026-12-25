import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { fileMentionAt, mentionNavigation } from '../src/components/chat/fileMention';
import { effectScope, ref } from 'vue';
import { createEngineDirectoryState } from '../src/stores/engineDirectory';
import type { EngineConnectionDTO } from '../../contracts/engine-connections';
import { engineDirectory, captureEngineView, leaveEngineSession, openResolvedEngineSession, resolveEngineSession } from '../src/services/engineSelection';
import type { FileMentionContext } from '../src/composables/useFileMentionSearch';
import { files, sessions } from '../src/api';
import { useFileMentionSearch } from '../src/composables/useFileMentionSearch';
import { adoptUserScope, clearUserScope } from '../src/utils/userScope';
import type { SessionMetadataDTO } from '../../contracts/session-catalog';

const connection: EngineConnectionDTO = { connection_id: 'same', owner_user_id: 'owner', name: 'Fixture', kind: 'builtin_local', endpoint: 'http://127.0.0.1', product_id: 'same-product', connection_revision: '1', product_auth_version: '1', product_key_version: '1', state: 'active', credential_configured: true, configuration_sharing_allowed: true, created_at: '', updated_at: '' };
const alternate: EngineConnectionDTO = { ...connection, connection_id: 'alternate', kind: 'manual_remote' };
const session = (id: string): SessionMetadataDTO => ({
  id, binding_state: 'bound', connection_id: connection.connection_id, product_id: connection.product_id,
  engine_session_id: `engine-${id}`, agent_id: 'main', title: id, group_name: null, project_path: null, project_id: null,
  pinned: 0, archived: 0, created_at: '', updated_at: '', forked_from_session_id: null, forked_from_reply_id: null,
  last_read_completed_run_id: null, last_read_completed_rev: 0,
});
async function useFixtureDirectory() {
  adoptUserScope(connection.owner_user_id);
  const directory = createEngineDirectoryState(connection.owner_user_id, 'mention-window', { list: async () => ({ connections: [connection, alternate] }) });
  await directory.load();
  engineDirectory.value = directory;
  leaveEngineSession(true);
  return directory;
}
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
for (const field of ['connection_revision', 'product_auth_version', 'product_key_version'] as const) {
  test(`same-ID ${field} changes on a bound engine invalidate selection and late success/error/finally`, async (t) => {
    const directory = await useFixtureDirectory();
    t.after(clearUserScope);
    t.mock.method(sessions, 'metadata', async (id: string) => ({ item: session(id) }));
    directory.select(alternate.connection_id);
    openResolvedEngineSession(await resolveEngineSession('same-session'));
    const original = files.search;
    const tasks: Array<{ signal?: AbortSignal; task: ReturnType<typeof deferred<ReturnType<typeof result>>> }> = [];
    files.search = (_input, signal) => { const task = deferred<ReturnType<typeof result>>(); tasks.push({ signal, task }); return task.promise; };
    const scope = effectScope(), search = scope.run(() => useFileMentionSearch(() => ({ deviceId: 'remote', workspace: '/work', sessionId: 'same-session' })))!;
    try {
      search.open(''); tasks[0].task.resolve(result('/work/first')); await flush();
      const row = search.items.value[0]; assert.equal(search.canSelect(row), true);
      directory.acceptConnection({ ...connection, [field]: '2' });
      assert.equal(search.visible.value, false, 'same namespace must not keep old candidates open');
      assert.equal(search.canSelect(row), false);
      search.open('');
      directory.acceptConnection({ ...connection, [field]: '3' });
      assert.equal(tasks[1].signal?.aborted, true);
      search.open(''); tasks[1].task.resolve(result('/work/stale-success')); await flush();
      assert.equal(search.loading.value, true, 'late finally must not finish the new request'); assert.deepEqual(search.items.value, []);
      tasks[2].task.resolve(result('/work/current')); await flush(); assert.equal(search.items.value[0].path, '/work/current');
      search.open('', true); directory.acceptConnection({ ...connection, [field]: '4' }); search.open('');
      tasks[3].task.reject(new Error('stale auth error')); await flush();
      assert.equal(search.loading.value, true); assert.equal(search.error.value, '');
      tasks[4].task.resolve(result('/work/current-again')); await flush(); assert.equal(search.items.value[0].path, '/work/current-again');
    } finally { scope.stop(); files.search = original; }
  });
}
test('binding changes and directory replacement invalidate file mentions; a home choice does not interrupt the same session', async (t) => {
  const directory = await useFixtureDirectory();
  t.after(clearUserScope);
  t.mock.method(sessions, 'metadata', async (id: string) => ({ item: session(id) }));
  const tasks: Array<ReturnType<typeof deferred<ReturnType<typeof result>>>> = [];
  t.mock.method(files, 'search', () => { const task = deferred<ReturnType<typeof result>>(); tasks.push(task); return task.promise; });
  const scope = effectScope(), search = scope.run(() => useFileMentionSearch(() => ({ deviceId: 'remote', workspace: '/work' })))!;
  t.after(() => scope.stop());

  search.open(''); tasks[0].resolve(result('/work/a')); await flush();
  const row = search.items.value[0];
  const home = directory.capture();
  openResolvedEngineSession(await resolveEngineSession('same-session'));
  assert.equal(directory.isCurrent(home), true);
  assert.equal(search.visible.value, false);
  assert.equal(search.canSelect(row), false);

  const bound = captureEngineView();
  assert.equal(bound?.product_session_id, 'same-session');
  search.open('');
  directory.select(alternate.connection_id);
  assert.deepEqual(captureEngineView(), bound);
  assert.equal(search.visible.value, true);
  assert.equal(search.loading.value, true);
  tasks[1].resolve(result('/work/bound')); await flush();
  assert.equal(search.canSelect(search.items.value[0]), true);

  search.open('', true);
  openResolvedEngineSession(await resolveEngineSession('next-session'));
  tasks[2].resolve(result('/work/stale')); await flush();
  assert.equal(search.visible.value, false);
  assert.deepEqual(search.items.value, []);

  search.open('');
  const replacement = createEngineDirectoryState('owner', 'mention-window', { list: async () => ({ connections: [connection] }) });
  await replacement.load();
  engineDirectory.value = replacement;
  directory.dispose();
  tasks[3].reject(new Error('old directory')); await flush();
  assert.equal(search.visible.value, false);
  assert.equal(search.error.value, '');
});
function at(text: string, cursor = text.length, options = {}) {
  return fileMentionAt(EditorState.create({ doc: text, selection: { anchor: cursor }, extensions: [markdown()] }), options);
}
test('@ starts only at whitespace/line boundary outside code, links, and existing references', () => {
  assert.deepEqual(at('before @src after', 11), { from: 7, to: 11, query: 'src' });
  assert.deepEqual(at('@'), { from: 0, to: 1, query: '' });
  assert.deepEqual(at('hello\n@目录'), { from: 6, to: 9, query: '目录' });
  for (const text of ['user@example.com', '`@src`', '```ts\n@src\n```', '    @src', '[label @src](https://example.com)', '@content[local:/a:#" @src"]', '@skill[test @src]']) {
    const cursor = text.indexOf('@src') + 4;
    assert.equal(at(text, cursor), null, text);
  }
  assert.equal(at('@src', 4, { composing: true }), null);
  assert.equal(at('@src', 4, { disabled: true }), null);
  assert.equal(fileMentionAt(EditorState.create({ doc: '@src', selection: { anchor: 0, head: 4 }, extensions: [markdown()] }), {}), null);
});
test('category menu opens without filesystem requests and enters the scoped file browser explicitly', async () => {
  const original = files.search;
  const requests: Array<{ task: ReturnType<typeof deferred<ReturnType<typeof result>>>; signal?: AbortSignal }> = [];
  files.search = (_input, signal) => { const task = deferred<ReturnType<typeof result>>(); requests.push({ task, signal }); return task.promise; };
  const context = ref<FileMentionContext>({ deviceId: 'remote', workspace: '/work', sessionId: 'one' });
  const scope = effectScope(), search = scope.run(() => useFileMentionSearch(() => context.value))!;
  try {
    search.openCategories();
    assert.equal(search.visible.value, true); assert.equal(search.mode.value, 'categories');
    assert.equal(search.isCurrent(), true); assert.equal(requests.length, 0);
    search.open(''); assert.equal(search.mode.value, 'files'); assert.equal(requests.length, 1);
    requests[0].task.resolve(result('/work/a')); await flush();
    const row = search.items.value[0]; assert.equal(search.canSelect(row), true);
    search.openCategories(); assert.equal(search.canSelect(row), false); assert.deepEqual(search.items.value, []);
    search.open(''); search.openCategories(); assert.equal(requests[1].signal?.aborted, true);
    requests[1].task.resolve(result('/work/stale')); await flush();
    assert.equal(search.mode.value, 'categories'); assert.deepEqual(search.items.value, []);
    context.value = { ...context.value, sessionId: 'two' }; assert.equal(search.visible.value, false);
    context.value = { ...context.value, workspace: '' }; search.openCategories();
    assert.equal(search.error.value, ''); assert.equal(requests.length, 2);
    search.open(''); assert.match(search.error.value, /工作目录/);
    context.value = { ...context.value, disabled: true }; search.openCategories(); assert.equal(search.visible.value, false);
  } finally { scope.stop(); files.search = original; }
});

test('menu consumes empty/loading Enter and Escape; arrows wrap and selection is explicit', () => {
  assert.deepEqual(mentionNavigation('Tab', 0, 0), { handled: false, index: 0, close: true });
  assert.deepEqual(mentionNavigation('Tab', 1, 2), { handled: true, index: 1, select: 1 });
  assert.deepEqual(mentionNavigation('Enter', 0, 0), { handled: true, index: 0 });
  assert.deepEqual(mentionNavigation('Enter', 1, 3), { handled: true, index: 1, select: 1 });
  assert.deepEqual(mentionNavigation('ArrowUp', 0, 3), { handled: true, index: 2 });
  assert.deepEqual(mentionNavigation('ArrowDown', 2, 3), { handled: true, index: 0 });
  assert.deepEqual(mentionNavigation('Escape', 1, 3), { handled: true, index: 1, close: true });
});
test('empty queries are immediate; session, engine, disabled and dispose invalidate both pending and selectable rows', async () => {
  const original = files.search, previousDirectory = engineDirectory.value;
  const requests: Array<{ signal?: AbortSignal; task: ReturnType<typeof deferred<ReturnType<typeof result>>> }> = [];
  files.search = (_input, signal) => { const task = deferred<ReturnType<typeof result>>(); requests.push({ signal, task }); return task.promise; };
  const context = ref<FileMentionContext>({ deviceId: 'remote', workspace: '/work', sessionId: 'one' });
  const scope = effectScope(), search = scope.run(() => useFileMentionSearch(() => context.value))!;
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
  try {
    search.open(''); assert.equal(requests.length, 1);
    requests[0].task.resolve(result('/work/a')); await flush();
    const oldRow = search.items.value[0]; assert.equal(search.canSelect(oldRow), true);
    search.open('next'); assert.deepEqual(search.items.value, []); assert.equal(search.canSelect(oldRow), false);
    context.value = { ...context.value, sessionId: 'two' };
    assert.equal(search.visible.value, false);
    search.open(''); assert.equal(requests.length, 2);
    const replacement = createEngineDirectoryState('a', 'new-window', { list: async () => ({ connections: [{ ...connection, owner_user_id: 'a', connection_id: 'new', product_id: 'new' }] }) });
    await replacement.load(); engineDirectory.value = replacement;
    assert.equal(requests[1].signal?.aborted, true);
    requests[1].task.reject(new Error('late offline')); await flush();
    assert.equal(search.error.value, ''); assert.equal(search.loading.value, false);
    search.open(''); context.value = { ...context.value, disabled: true };
    assert.equal(requests[2].signal?.aborted, true);
    requests[2].task.resolve(result('/wrong')); await flush(); assert.deepEqual(search.items.value, []);
    context.value = { ...context.value, disabled: false };
    search.open(''); scope.stop(); assert.equal(requests[3].signal?.aborted, true);
    requests[3].task.resolve(result('/wrong')); await flush(); assert.deepEqual(search.items.value, []);
  } finally { scope.stop(); files.search = original; engineDirectory.value = previousDirectory; }
});
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: Error) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const result = (path: string) => ({ items: [{ name: 'a', path, relativePath: 'a', type: 'file' as const }], incomplete: false, errors: [] });
test('search debounce, cancellation, retry and context/user late response isolation', async () => {
  const original = files.search;
  const requests: Array<{ signal?: AbortSignal; task: ReturnType<typeof deferred<ReturnType<typeof result>>> }> = [];
  files.search = (_input, signal) => { const task = deferred<ReturnType<typeof result>>(); requests.push({ signal, task }); return task.promise; };
  const context = ref({ deviceId: 'remote', workspace: '/work' });
  const scope = effectScope(); const search = scope.run(() => useFileMentionSearch(() => context.value))!;
  try {
    search.open('a'); search.open('ab');
    assert.equal(requests.length, 0);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(requests.length, 1);
    context.value = { deviceId: 'other', workspace: '/work' };
    assert.equal(requests[0].signal?.aborted, true);
    requests[0].task.resolve(result('/old'));
    await Promise.resolve(); await Promise.resolve();
    assert.equal(search.visible.value, false); assert.deepEqual(search.items.value, []);
    search.open('new'); await new Promise(resolve => setTimeout(resolve, 150));
    requests[1].task.reject(new Error('offline'));
    await Promise.resolve(); await Promise.resolve();
    assert.match(search.error.value, /offline/);
    search.retry(); await new Promise(resolve => setTimeout(resolve, 150));
    requests[2].task.resolve(result('/new'));
    await Promise.resolve(); await Promise.resolve();
    assert.equal(search.items.value[0].path, '/new');
    search.open('later'); await new Promise(resolve => setTimeout(resolve, 150));
    clearUserScope(); requests[3].task.resolve(result('/wrong-owner'));
    await Promise.resolve(); await Promise.resolve();
    assert.equal(search.visible.value, false); assert.deepEqual(search.items.value, []);
    context.value = { deviceId: 'remote', workspace: '' }; search.open('');
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(requests.length, 4); assert.match(search.error.value, /工作目录/);
  } finally { scope.stop(); files.search = original; }
});
