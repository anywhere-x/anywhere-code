import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { EngineStartupError } from '@anywhere-x/engine-runtime'

const state = vi.hoisted(() => ({
  root: '', components: undefined as Record<string, unknown> | undefined,
  upgrade: vi.fn(), start: vi.fn(), stop: vi.fn(), url: vi.fn(),
}))
vi.mock('@anywhere-x/engine-runtime', async (importOriginal) => ({
  ...await importOriginal<typeof import('@anywhere-x/engine-runtime')>(),
  upgradeEngineDatabase: state.upgrade, startEngine: state.start,
  stopEngine: state.stop,
}))
vi.mock('../config', () => ({
  productConfig: {
    get dataRoot() { return state.root },
    get engineComponents() { return state.components },
  },
  setRuntimeEngineUrl: state.url,
}))
// Which executable is started is resolved elsewhere; here it is a fixed path the assertions can name.
vi.mock('./engine/executable', () => ({ resolveEngineExecutable: async () => '/fixture/anywhere-engine' }))
// The Device executable is settled once at startup, before the engine is started, and is resolved elsewhere;
// here it is the fixed absolute path the product hands the engine, as the start's configuration must name it.
vi.mock('./local-device-runtime', () => ({ requirePreparedLocalDeviceExecutable: () => '/fixture/bin/anywhere-device' }))
import { startEmbeddedEngine as startWithProfile, stopEmbeddedEngine } from './engine/runtime'
import { followAddress } from './engine/runtime.test-support';
const startEmbeddedEngine = () => startWithProfile({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress })

beforeEach(async () => {
  state.root = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-engine-config-'))
  state.components = undefined
  state.start.mockReset().mockResolvedValue({ baseUrl: 'http://127.0.0.1:12345' })
  state.upgrade.mockReset()
  state.stop.mockReset()
  state.url.mockReset()
})
afterEach(async () => {
  await stopEmbeddedEngine()
  await fs.rm(state.root, { recursive: true, force: true })
})

it('declares single deployment mode in the full engine Config passed to the runtime SDK', async () => {
  expect(await startEmbeddedEngine()).toBe('http://127.0.0.1:12345')
  const options = state.start.mock.calls[0][0]
  expect(options.config.server.deployment_mode).toBe('single')
  expect(options.config.components).toEqual({
    store: { type: 'sqlite', config: { path: 'engine.db' } },
    message_bus: { type: 'in_process', config: {} },
  })
  expect(options.dataDir).toBe(path.join(state.root, 'engine'))
  expect(state.url).toHaveBeenCalledWith('http://127.0.0.1:12345')
})

it('propagates invalid infrastructure startup failures without publishing an engine URL', async () => {
  state.components = { store: { type: 'postgres', config: {} } }
  // The SDK reports the process exit without forwarding raw deployment errors.
  const failure = new EngineStartupError('引擎启动即退（退出码 1）。')
  state.start.mockRejectedValueOnce(failure)
  await expect(startEmbeddedEngine()).rejects.toBe(failure)
  expect(state.url).not.toHaveBeenCalled()
  expect(state.stop).not.toHaveBeenCalled()
})

it('refuses to regenerate a missing identity alongside existing Engine data', async () => {
  await startEmbeddedEngine()
  await stopEmbeddedEngine()
  await fs.unlink(path.join(state.root, 'engine', 'local-identity.json'))
  await fs.writeFile(path.join(state.root, 'engine', 'engine.db'), 'historical-fixture-evidence')
  await expect(startEmbeddedEngine()).rejects.toMatchObject({ code: 'ENGINE_LOCAL_IDENTITY_UNRESOLVED' })
  expect(state.start).toHaveBeenCalledTimes(1)
  await expect(fs.stat(path.join(state.root, 'engine', 'local-identity.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('passes configured components to the SDK and preserves the master key on restart', async () => {
  state.components = {
    store: { type: 'postgres', config: { dsn: 'postgresql://fixture@127.0.0.1/dev' } },
    message_bus: { type: 'redis', config: { host: '127.0.0.1', port: 6379, db: 1 } },
  }
  await startEmbeddedEngine()
  const first = state.start.mock.calls[0][0]
  expect(first.config.components).toEqual(state.components)
  expect(state.upgrade).not.toHaveBeenCalled()
  expect(first.config.server.local_devices).toBe('allow')
  expect(first.config.server.local_runtime.device_executable).toBe('/fixture/bin/anywhere-device')
  await stopEmbeddedEngine()
  await startEmbeddedEngine()
  expect(state.start.mock.calls[1][0].config.server.master_keys).toEqual(first.config.server.master_keys)
  // A start after a stop names the same Device executable as the one before: the path does not change within a process.
  expect(state.start.mock.calls[1][0].config.server.local_runtime.device_executable).toBe('/fixture/bin/anywhere-device')
  expect(state.start.mock.calls[1][0].config.server.local_runtime).toEqual(first.config.server.local_runtime)
  expect(first.config.server).not.toHaveProperty('deployment_id')
  expect(first.config.server).not.toHaveProperty('node_id')
  expect(state.start.mock.calls[1][0].config.server.transport_key).toBe(first.config.server.transport_key)
  expect(first.config.auth).toEqual({ allow_product_registration: true })
  expect(first.config.server.transport_key).toContain('BEGIN PRIVATE KEY')
})

it('upgrades the configured local store rather than the default path', async () => {
  state.components = { store: { type: 'sqlite', config: { path: 'custom.db' } } }
  await startEmbeddedEngine()
  expect(state.upgrade).toHaveBeenCalledWith({ executablePath: '/fixture/anywhere-engine', dataDir: path.join(state.root, 'engine'), sqlitePath: 'custom.db' })
})
