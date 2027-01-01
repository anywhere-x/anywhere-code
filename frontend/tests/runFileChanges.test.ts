import assert from 'node:assert/strict';
import test from 'node:test';
import type { TimelineItem } from '@anywhere-x/engine-sdk';
import { ConversationStore } from '@anywhere-x/conversation-skeleton';
import { deriveRows } from '@anywhere-x/conversation-skeleton';
import { TimelineReplay } from "./fixtures/timelineReplay";
import { chatViewPolicy } from '../src/view/timelinePolicy';
import type { RunFileChangesItem } from '../src/view/runFileChanges';

function entry(key: string, kind: string, payload: Record<string, unknown>, seq: number, runId = 'r', rev = 1): TimelineItem {
  return { entry_key: key, kind, payload, seq, idx: 0, last_seq: seq, rev, run_id: runId, step: 1 } as TimelineItem;
}
const run = (outcome?: string, rev = 1, id = 'r') => entry(id, 'run', outcome ? { outcome } : {}, 1, id, rev);
const diff = { path: '/src/app.ts', change: 'modified', added: 3, removed: 1, patch: '@@ -1 +1 @@\n-old\n+new\n', patch_truncated: false };
function tool(key: string, change: Record<string, unknown> | null = diff, outcome = 'completed', name = 'Edit', seq = 2, runId = 'r') {
  return entry(key, 'tool.ended', { call_id: key, name, arguments: { path: 'app.ts', old_text: 'plan', new_text: 'not applied' }, outcome, ...(change ? { file_change: change } : {}) }, seq, runId);
}
function setup() {
  const store = new ConversationStore('test');
  const sync = new TimelineReplay(store, chatViewPolicy);
  const ingest = (...timeline: TimelineItem[]) => sync.commit({ timeline }, { kind: 'incremental' });
  const cards = () => store.state.nodes.filter(node => node.kind === 'runFileChanges') as RunFileChangesItem[];
  return { store, sync, ingest, cards };
}

test('RFC-01/02: only settled runs show confirmed changes; repeats and stale events do not double counts', () => {
  const { ingest, cards } = setup();
  ingest(run(), tool('a'));
  assert.equal(cards().length, 0);
  ingest(run('completed', 2));
  assert.equal(cards().length, 1);
  assert.deepEqual(cards()[0].files.map(({ path, added, removed }) => ({ path, added, removed })), [{ path: diff.path, added: 3, removed: 1 }]);
  ingest(tool('a'), run('completed', 2), run(undefined, 1));
  assert.equal(cards()[0].files[0].added, 3);
  ingest(tool('b', { ...diff, added: 2, removed: 4 }, 'completed', 'Write', 4));
  assert.equal(cards()[0].files.length, 1);
  assert.equal(cards()[0].files[0].added, 5);
  assert.equal(cards()[0].files[0].removed, 5);
  assert.deepEqual(cards()[0].files[0].edits.map(edit => edit.key), ['a', 'b']);
});

test('RFC-01: failed/denied/interrupted, pending, parameter previews, and other tools are excluded', () => {
  const { ingest, cards } = setup();
  ingest(run('completed'), tool('failed', diff, 'failed'), tool('denied', diff, 'denied'), tool('interrupted', diff, 'interrupted'), tool('planned', null), tool('bash', diff, 'completed', 'Bash'), entry('pending', 'tool.dispatched', { name: 'Edit', arguments: { path: 'x', old_text: 'a', new_text: 'b' } }, 5));
  assert.equal(cards().length, 0);
});

test('RFC-02: unknown counts remain unknown; empty new files count; identical writes do not', () => {
  const { ingest, cards } = setup();
  ingest(run('interrupted'), tool('same', { ...diff, added: 0, removed: 0, patch: '' }), tool('empty', { path: '/empty.txt', change: 'created', added: 0, removed: 0, patch: '' }), tool('huge', { ...diff, path: '/large.txt', added: null, removed: null, patch: '' }));
  assert.deepEqual(cards()[0].files.map(file => [file.path, file.added, file.removed]), [['/empty.txt', 0, 0], ['/large.txt', null, null]]);
});

test('RFC-03: summary-only history gains a pinned card after detail; card follows answer, no final answer required', () => {
  const { ingest, cards, store } = setup();
  const ended = run('completed', 2);
  const answer = entry('answer', 'model.call.content', { content: 'done' }, 8);
  ingest(ended, answer);
  assert.equal(cards().length, 0);
  ingest(tool('loaded-later'));
  const rows = deriveRows(store.state.nodes);
  const block = rows.find(row => row.kind === 'runBlock');
  assert.ok(block && block.kind === 'runBlock');
  const pinned = block.rows.filter(row => row.kind === 'single' && row.item.pin);
  assert.deepEqual(pinned.map(row => row.key), ['answer', 'r:file-changes']);
  assert.equal(cards()[0].pin, true);
  ingest(run('failed', 1, 'other'), tool('other-tool', diff, 'completed', 'Edit', 10, 'other'));
  assert.equal(cards().length, 2);
  assert.equal(cards()[1].files[0].added, 3);
});

test('RFC-02/03: replaying loaded history matches live projection; reset removes obsolete summaries', () => {
  const live = setup(), replay = setup();
  live.ingest(run(), tool('a'));
  live.ingest(run('completed', 2));
  replay.ingest(tool('a'), run('completed', 2));
  assert.deepEqual(live.cards().map(card => card.files), replay.cards().map(card => card.files));
  replay.sync.reset();
  replay.ingest(run('completed', 2));
  assert.equal(replay.cards().length, 0);
});

test('RFC-02/05: same paths on different execution devices never merge; missing device stays unknown', () => {
  const { ingest, cards } = setup();
  ingest(run('completed'),
    tool('on-a', { ...diff, device_id: 'device-a' }),
    tool('on-b', { ...diff, device_id: 'device-b', added: 8 }, 'completed', 'Write', 3),
    tool('unknown', diff, 'completed', 'Edit', 4),
    tool('on-a-again', { ...diff, device_id: 'device-a', added: 2 }, 'completed', 'Edit', 5));
  const files = cards()[0].files;
  assert.equal(files.length, 3);
  assert.equal(new Set(files.map(file => file.key)).size, 3);
  assert.deepEqual(files.map(file => [file.deviceId, file.path, file.added, file.edits.length]), [
    ['device-a', diff.path, 5, 2], ['device-b', diff.path, 8, 1], [null, diff.path, 3, 1],
  ]);
  // A current workspace snapshot is not evidence of where a historical file operation executed.
  ingest(entry('switch', 'tool.ended', { name: 'SwitchWorkspace', outcome: 'completed', workspaces: { current_workspace_id: 'elsewhere', list: [{ id: 'elsewhere', device_id: 'device-c', cwd: '/src' }] } }, 6));
  assert.equal(cards()[0].files.find(file => file.deviceId === null)?.edits[0].key, 'unknown');
});

test('apply_patch includes a confirmed empty file deletion and excludes rejected calls', () => {
  const { ingest, cards } = setup();
  ingest(run('completed'), tool('deleted', { ...diff, change: 'deleted', patch: '', added: 0, removed: 0 }, 'completed', 'apply_patch'),
    tool('denied', diff, 'denied', 'apply_patch', 3));
  assert.deepEqual(cards()[0].files[0].edits.map(edit => edit.change.change), ['deleted']);
});

test('batch patches: only confirmed files survive a later failure and duplicate delivery', () => {
  const { ingest, cards, store } = setup();
  const batch = entry('batch', 'tool.ended', { name: 'apply_patch', call_id: 'batch', outcome: 'failed', file_changes: [
    { ...diff, outcome: 'completed', change: 'moved', from_path: '/old.ts', path: '/new.ts' },
    { ...diff, outcome: 'completed', change: 'deleted', path: '/deleted.ts', added: 0 },
    { ...diff, outcome: 'failed', path: '/failed.ts' }, { ...diff, outcome: 'skipped', path: '/later.ts' },
  ] }, 3);
  ingest(run('completed'), batch); ingest(batch);
  assert.deepEqual(cards()[0].files.map(f => [f.path, f.added, f.removed]), [['/new.ts', 3, 1], ['/deleted.ts', 0, 1]]);
  assert.equal(cards()[0].files[0].edits[0].change.from_path, '/old.ts');
  // The call is one item per file, each carrying its own outcome; delivering it twice adds nothing.
  const items = store.state.nodes.filter(n => n.kind === 'toolCall');
  assert.deepEqual(items.map(n => n.key), ['batch#0', 'batch#1', 'batch#2', 'batch#3']);
});


test('apply_patch: split move failure counts the confirmed overwrite, not the failed deletion', () => {
  const { ingest, cards } = setup();
  const batch = entry('move', 'tool.ended', { name: 'apply_patch', call_id: 'move', outcome: 'failed', file_changes: [
    { ...diff, outcome: 'completed', change: 'modified', path: '/target.ts' },
    { ...diff, outcome: 'failed', change: 'deleted', path: '/source.ts', added: null, removed: null, patch: '', patch_truncated: true },
  ] }, 3);
  ingest(run('completed'), batch); ingest(batch);
  assert.deepEqual(cards()[0].files.map(f => [f.path, f.edits.length]), [['/target.ts', 1]]);
});
