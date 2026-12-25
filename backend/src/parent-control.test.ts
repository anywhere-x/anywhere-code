import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { bindParentControl } from './parent-control';

it('only a parent with an inherited IPC channel can request shutdown', () => {
  const bare = new EventEmitter(), stop = vi.fn();
  bindParentControl(bare as unknown as NodeJS.Process, stop);
  bare.emit('message', { type: 'anywhere:shutdown' }); bare.emit('disconnect');
  expect(stop).not.toHaveBeenCalled();
});

it('the fixed shutdown message and parent disconnect enter the existing drain boundary', () => {
  const parent = Object.assign(new EventEmitter(), { send: vi.fn() }), stop = vi.fn();
  bindParentControl(parent as unknown as NodeJS.Process, stop);
  for (const message of [null, 'shutdown', { type: 'exec', command: 'shutdown' }, { type: 'fixture:shutdown' }, {}]) parent.emit('message', message);
  expect(stop).not.toHaveBeenCalled();
  parent.emit('message', { type: 'anywhere:shutdown' });
  expect(stop).toHaveBeenCalledTimes(1);
  parent.emit('disconnect'); parent.emit('disconnect');
  expect(stop).toHaveBeenCalledTimes(2);
});

function ipcParent() {
  return Object.assign(new EventEmitter(), { send: vi.fn() });
}
const replies = (parent: ReturnType<typeof ipcParent>) =>
  parent.send.mock.calls.map(([message]) => message).filter(m => m.type === 'anywhere:quit-status-result');

it('answers the quit-status query with the authoritative working count and the same requestId', async () => {
  const parent = ipcParent(), stop = vi.fn(), readWorking = vi.fn(async () => 3);
  bindParentControl(parent as unknown as NodeJS.Process, stop, readWorking);
  parent.emit('message', { type: 'anywhere:quit-status', requestId: 'req-1' });
  await vi.waitFor(() => expect(replies(parent)).toHaveLength(1));
  expect(replies(parent)).toEqual([{ type: 'anywhere:quit-status-result', requestId: 'req-1', working: 3 }]);
  expect(readWorking).toHaveBeenCalledTimes(1);
  expect(stop).not.toHaveBeenCalled();
});

it('a failed or malformed read is unknown (null), never idle 0', async () => {
  const parent = ipcParent(), stop = vi.fn();
  const readWorking = vi.fn()
    .mockRejectedValueOnce(new Error('engine unreachable'))
    .mockResolvedValueOnce(-1 as unknown as number)
    .mockResolvedValueOnce(1.5 as unknown as number);
  bindParentControl(parent as unknown as NodeJS.Process, stop, readWorking);
  for (const requestId of ['a', 'b', 'c']) parent.emit('message', { type: 'anywhere:quit-status', requestId });
  await vi.waitFor(() => expect(replies(parent)).toHaveLength(3));
  expect(replies(parent)).toEqual(['a', 'b', 'c'].map(requestId => ({ type: 'anywhere:quit-status-result', requestId, working: null })));
});

it('without a reader the answer stays unknown; malformed queries and other messages get no reply', async () => {
  const parent = ipcParent(), stop = vi.fn();
  bindParentControl(parent as unknown as NodeJS.Process, stop);
  for (const message of [
    { type: 'anywhere:quit-status' },
    { type: 'anywhere:quit-status', requestId: '' },
    { type: 'anywhere:quit-status', requestId: 7 },
    { type: 'anywhere:quit-status-result', requestId: 'x', working: 0 },
    { type: 'fixture:quit-status', requestId: 'x' },
    'anywhere:quit-status', null,
  ]) parent.emit('message', message);
  parent.emit('message', { type: 'anywhere:quit-status', requestId: 'ok' });
  await vi.waitFor(() => expect(replies(parent)).toHaveLength(1));
  expect(replies(parent)).toEqual([{ type: 'anywhere:quit-status-result', requestId: 'ok', working: null }]);
  expect(stop).not.toHaveBeenCalled();
});

it('concurrent queries share one in-flight read; a later query reads fresh state', async () => {
  const parent = ipcParent(), stop = vi.fn();
  let release!: (count: number) => void;
  const readWorking = vi.fn()
    .mockImplementationOnce(() => new Promise<number>(resolve => { release = resolve; }))
    .mockResolvedValueOnce(0);
  bindParentControl(parent as unknown as NodeJS.Process, stop, readWorking);
  parent.emit('message', { type: 'anywhere:quit-status', requestId: 'first' });
  parent.emit('message', { type: 'anywhere:quit-status', requestId: 'second' });
  expect(readWorking).toHaveBeenCalledTimes(1);
  release(2);
  await vi.waitFor(() => expect(replies(parent)).toHaveLength(2));
  expect(replies(parent)).toEqual([
    { type: 'anywhere:quit-status-result', requestId: 'first', working: 2 },
    { type: 'anywhere:quit-status-result', requestId: 'second', working: 2 },
  ]);
  parent.emit('message', { type: 'anywhere:quit-status', requestId: 'third' });
  await vi.waitFor(() => expect(replies(parent)).toHaveLength(3));
  expect(readWorking).toHaveBeenCalledTimes(2);
  expect(replies(parent)[2]).toEqual({ type: 'anywhere:quit-status-result', requestId: 'third', working: 0 });
});

it('a bare process without an IPC channel neither replies nor reads', () => {
  const bare = new EventEmitter(), stop = vi.fn(), readWorking = vi.fn();
  bindParentControl(bare as unknown as NodeJS.Process, stop, readWorking);
  bare.emit('message', { type: 'anywhere:quit-status', requestId: 'x' });
  expect(readWorking).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
});