import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEVICE_PROTOCOL_VERSION } from '@anywhere-x/device-protocol';
import express from 'express'
import request from 'supertest'
import { EngineError, TransportError, type DeviceFacts } from '@anywhere-x/engine-sdk'
import { ScopedEngineClients } from '../services/engine/scoped-clients'
import { unsupportedEngineIdentitySDK } from '../services/engine/identity'
import { EngineContextResolver, type EngineConnectionRecord } from '../services/engine/context'
const state = vi.hoisted(() => ({
  items: [] as Array<Record<string, unknown>>, calls: [] as string[], fail: new Set<string>(), agents: vi.fn(),
  beforeProbe: new Map<string, () => Promise<void>>(),
  facts: new Map<string, DeviceFacts>(),
  connection: {
    connection_id: 'builtin-1', connection_revision: '1', kind: 'builtin_local', name: 'Embedded', state: 'active',
    credential_configured: true, configuration_sharing_allowed: false, local_device_allowed: true, endpoint: 'http://engine.test',
    product_id: 'prod', product_auth_version: '1', product_key_version: '1', principal_scope: 'backend_service',
    engine_subject: 'subject', owner_user_id: 'test-user', credential_ref: 'ref', engine_api_version: '1',
    client_sdk_version: 'fixture', transport_key_revision: 'fixture', endpoint_policy: 'trusted_host_loopback',
    created_at: '', updated_at: '',
  } satisfies EngineConnectionRecord,
}))
const fixtureStore = {
  primaryBuiltin: () => state.connection,
  connection: (owner: string, id: string) => owner === state.connection.owner_user_id && id === state.connection.connection_id
    ? { ...state.connection } : undefined,
  ownsSession: () => false,
  session: () => undefined,
}
vi.mock('../services/engine/connection', () => ({ getClient: () => ({ agents: state.agents, probeDevice: () => { throw new Error('no engine fallback') } }), EngineNotRegisteredError: class extends Error {}, engineBaseUrl: () => 'http://engine.test' }))
vi.mock('../services/engine/backend-context', () => ({
  engineBackendServices: () => ({ vault: { read: () => 'PEM' }, store: fixtureStore }),
}))
vi.mock('../services/device-resolver', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/device-resolver')>()),
  catalogueDevices: () => state.items,
  deploymentDevice: () => undefined,
  requireDeviceForEngine: (id: string, owner: string) => {
    expect(owner).toBe('test-user')
    const item = state.items.find(item => item.device_id === id)
    if (!item) throw new Error('unknown device')
    return { ...item, config: { root_path: '/root' }, ...(item.https_installed ? { installedHttps: true } : {}), ...(item.type === 'http' ? { endpoints: { base_url: (item.base_url as string) ?? 'http://127.0.0.1:8080', headers: { Authorization: 'Bearer fixture-device-token' } } } : {}) }
  },
}))
vi.mock('../services/default-user', () => ({ defaultUserId: () => state.connection.owner_user_id }))
vi.mock('../middleware/auth', () => ({ resolveRequestUserId: () => state.connection.owner_user_id }))
vi.mock('@anywhere-x/engine-sdk', async importOriginal => ({ ...(await importOriginal<object>()), signProductJwt: () => 'test-jwt' }))
// The engine declares local-device availability; tests stub the declaration endpoint.
const engineDeclaration = { product_id: 'prod', product_auth_version: '1', product_key_version: '1', product_revision: '1', engine_api_version: '1', supported_transports: ['http'], features: [], local_devices: { allowed: true, runtime_bound: true, available: true } }
const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(engineDeclaration), { status: 200, headers: { 'content-type': 'application/json' } }))
vi.stubGlobal('fetch', fetchMock)
vi.mock('../services/device-runtime-client', async importOriginal => {
  const actual = await importOriginal<typeof import('../services/device-runtime-client')>()
  const connect = (detail: { device_id: string; type: string }) => ({ capabilities: async () => {
    state.calls.push(detail.device_id)
    await state.beforeProbe.get(detail.device_id)?.()
    if (!['local', 'http'].includes(detail.type)) throw new Error('unsupported virtualfs')
    if (state.fail.has(detail.device_id)) throw Object.assign(new Error('device offline'), { code: 'DEVICE_UNAVAILABLE' })
    return state.facts.get(detail.device_id) ?? { protocol_version: 10, device_id: detail.device_id, os: 'windows', shell: 'powershell.exe', shell_syntax: 'Declared PowerShell syntax; no &&' }
  } })
  return { ...actual, connectDeviceDetail: connect, connectProductDevice: (id: string) => connect(state.items.find(item => item.device_id === id) as never) }
})
import router, { createDeviceRoutes } from './devices'
import { createEngineSessionContextMiddleware } from '../routes/engine-session-context';
function app() {
  const value = express();
  value.use(express.json(), createEngineSessionContextMiddleware(() => ({
    resolver: new EngineContextResolver(fixtureStore),
    store: fixtureStore,
  }) as never));
  value.use(router); return value;
}
function add(id: string, type = 'local', enabled = true) { state.items.push({ id, device_id: id, name: id, type, enabled }) }
beforeEach(() => { state.items = []; state.calls = []; state.fail.clear(); state.beforeProbe.clear(); state.facts.clear(); state.agents.mockReset(); state.agents.mockResolvedValue({ agents: [] }); fetchMock.mockReset(); fetchMock.mockImplementation(async () => Response.json(engineDeclaration)) })
// Speaks the protocol the installed SDK speaks, so the product treats it as a current Device
// (DV-26). A literal here would make this fixture a stale Device on the next version.
const plainHttpFacts: DeviceFacts = {
  protocol_version: DEVICE_PROTOCOL_VERSION, device_id: 'physical-http-device',
  runtime_instance_id: 'fixture-instance', runtime_version: 'fixture-runtime',
  os: 'linux', arch: 'x64', shell: '/bin/sh', directories: { home: '/fixture' },
  directory_status: { home: 'available', tmp: 'missing', desktop: 'unsupported', downloads: 'unsupported',
    documents: 'missing', pictures: 'unknown', music: 'error', movies: 'unsupported' },
  sandbox: 'none', sandbox_reason: 'fixture', scan_no_follow_symlinks: true, request_dedupe: false, file_create_new: true,
  admission_clock: { domain: 'device_runtime_monotonic', clock_id: 'fixture-clock', sample_id: 'fixture-sample',
    runtime_instance_id: 'fixture-instance', probe_request_id: 'fixture-request', device_sent_at: '2026-01-01T00:00:00.000Z',
    sample_expires_at: '2026-01-01T00:05:00.000Z', precision_ms: 1, max_rate_error_ppm: 1000,
    default_admission_horizon_ms: 30000, max_admission_horizon_ms: 300000 },
}

function scopedStatusApp(sharing = true) {
  const remote = { ...state.connection, connection_id: 'chosen-engine', endpoint: 'https://chosen.test',
    kind: 'manual_remote', configuration_sharing_allowed: sharing } as const
  const binding = { owner_user_id: 'test-user', product_session_id: 'restored', connection_id: remote.connection_id,
    product_id: remote.product_id, engine_session_id: 'fixed-session', main_agent_id: 'main', binding_revision: '1' }
  const ownsSession = (owner: string, id: string) => owner === binding.owner_user_id && id === binding.product_session_id
  const store = { ...fixtureStore, ownsSession, session: (owner: string, id: string) => ownsSession(owner, id) ? binding : undefined,
    connection: (owner: string, id: string) => owner === remote.owner_user_id && id === remote.connection_id
      ? remote : fixtureStore.connection(owner, id) }
  const resolver = new EngineContextResolver(store)
  const sdk = { ...unsupportedEngineIdentitySDK, signProductJwt: () => 'chosen-engine-jwt' }
  const clients = new ScopedEngineClients(sdk, { read: () => 'test-key' } as never, context => resolver.assertCurrent(context))
  const seal = vi.fn(async (_context, _token) => ({ $enc: 'fixture-sealed-token' }))
  const middleware = createEngineSessionContextMiddleware(() => ({ store, resolver, clients, keys: { seal } }) as never)
  const server = express().use(express.json()).use('/api/devices', createDeviceRoutes(middleware))
  return { status: (body: object) => request(server).post('/api/devices/status').send(body), seal }
}

describe('plain HTTP workspace observation', () => {
  it.each([{ connection_id: 'chosen-engine' }, { session_id: 'restored' }])('uses the authorized scope %j without waiting for Engine status', async scope => {
    add('selected', 'http'); add('sibling', 'http')
    state.facts.set('selected', plainHttpFacts)
    const { status, seal } = scopedStatusApp()
    const release = Promise.withResolvers<Response>()
    fetchMock.mockImplementation(async () => release.promise)
    try {
      const reply = await status({ ...scope, device_id: 'selected' }).expect(200)
      expect(reply.body).toMatchObject({ engine_reachable: null, devices: [{ device_id: 'selected', direct: true, online: true,
        capabilities: { device_id: 'physical-http-device', os: 'linux', shell: '/bin/sh' } }] })
      expect(state.calls).toEqual(['selected'])
      expect(seal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ connection: expect.objectContaining({ connection_id: 'chosen-engine' }) }), 'fixture-device-token')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe('https://chosen.test/v1/devices/probe')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer chosen-engine-jwt')
      expect(JSON.parse(String(init?.body))).toMatchObject({ capabilities_only: true, workspace: { path: '/root', device: {
        id: 'selected', type: 'http', base_url: 'http://127.0.0.1:8080', device_id: 'physical-http-device', token: { $enc: 'fixture-sealed-token' },
      } } })
      expect(String(init?.body)).not.toContain('fixture-device-token')
      expect(reply.text).not.toContain('fixture-sealed-token')
    } finally {
      release.resolve(Response.json({ reachable: false, error: 'DEVICE_UNAVAILABLE' }))
    }
  })

  it('reports a Runtime that answered with an incompatible protocol as online, with its refusal code', async () => {
    // An installed Runtime is reached over HTTPS and probed through the Engine; that is the path an
    // incompatible protocol comes back on.
    add('legacy', 'http')
    const item = state.items.find(item => item.device_id === 'legacy')
    item.base_url = 'https://legacy.example.test:9443'
    const { status } = scopedStatusApp()
    // The Engine reached the Runtime and the Runtime answered — its protocol is just too old to talk to. A probe
    // that got an answer proves the Runtime is running and installed; hiding that behind `online: false` left the
    // most out-of-date Runtime without any upgrade entry, because an upgrade is only offered for a Runtime the
    // probe could talk to.
    fetchMock.mockImplementationOnce(async () => Response.json({ reachable: false, error: 'DEVICE_PROTOCOL_TOO_OLD' }))
    const legacy = await status({ connection_id: 'chosen-engine', device_id: 'legacy' }).expect(200)
    expect(legacy.body.devices).toMatchObject([{ device_id: 'legacy', online: true, error_code: 'DEVICE_PROTOCOL_INCOMPATIBLE' }])
    // An answer that never came still means offline.
    fetchMock.mockImplementationOnce(async () => { throw new TypeError('fetch failed') })
    const gone = await status({ connection_id: 'chosen-engine', device_id: 'legacy' }).expect(200)
    expect(gone.body.devices).toMatchObject([{ device_id: 'legacy', online: false, error_code: 'ENGINE_UNREACHABLE' }])
  })

  describe('the declared update state of an installed Runtime', () => {
    /** An installed Runtime on the HTTPS path, so it is probed through the Engine like a real one. */
    function installed(id: string) {
      add(id, 'http')
      const item = state.items.find(item => item.device_id === id)!
      item.base_url = `https://${id}.example.test:9443`
      item.https_installed = true
    }

    it('is current for a Runtime that answered with this build\'s protocol version', async () => {
      installed('current')
      const { status } = scopedStatusApp()
      fetchMock.mockImplementationOnce(async () => Response.json({ reachable: true, root: '/root', protocol_version: DEVICE_PROTOCOL_VERSION,
        capabilities: { ...plainHttpFacts, device_id: 'current' } }))
      const reply = await status({ connection_id: 'chosen-engine', device_id: 'current' }).expect(200)
      expect(reply.body.devices).toMatchObject([{ device_id: 'current', online: true, https_runtime_update: 'current' }])
    })

    it('is unknown, never "available", for a Runtime that is not reachable: nothing was reported to judge by', async () => {
      installed('offline')
      const { status } = scopedStatusApp()
      fetchMock.mockImplementationOnce(async () => { throw new TypeError('fetch failed') })
      const reply = await status({ connection_id: 'chosen-engine', device_id: 'offline' }).expect(200)
      expect(reply.body.devices).toMatchObject([{ device_id: 'offline', online: false, https_runtime_update: 'unknown' }])
    })

    it('is unknown for a Runtime whose protocol does not pair: the refusal code is what says it needs an update', async () => {
      installed('old')
      const { status } = scopedStatusApp()
      fetchMock.mockImplementationOnce(async () => Response.json({ reachable: false, error: 'DEVICE_PROTOCOL_TOO_OLD' }))
      const reply = await status({ connection_id: 'chosen-engine', device_id: 'old' }).expect(200)
      // No version was reported in a shape this build can compare: the Engine already refused the pairing, and
      // the client reads that refusal. The update state does not repeat it as a second, invented fact.
      expect(reply.body.devices).toMatchObject([{ device_id: 'old', online: true, error_code: 'DEVICE_PROTOCOL_INCOMPATIBLE', https_runtime_update: 'unknown' }])
    })

    it('is not answered at all for a device that is not a Runtime Anywhere installed', async () => {
      add('plain', 'http')
      state.items.find(item => item.device_id === 'plain')!.base_url = 'https://plain.example.test:9443'
      const { status } = scopedStatusApp()
      fetchMock.mockImplementationOnce(async () => Response.json({ reachable: true, root: '/root', protocol_version: DEVICE_PROTOCOL_VERSION,
        capabilities: { ...plainHttpFacts, device_id: 'plain' } }))
      const reply = await status({ connection_id: 'chosen-engine', device_id: 'plain' }).expect(200)
      expect(reply.body.devices).toMatchObject([{ device_id: 'plain', online: true }])
      expect(reply.body.devices[0]).not.toHaveProperty('https_runtime_update')
    })
  })

  it('does not project unscoped, bulk, unauthorized, disabled, or directly unreachable Devices', async () => {
    add('selected', 'http'); add('disabled', 'http', false)
    state.facts.set('selected', plainHttpFacts)
    const { status, seal } = scopedStatusApp()
    const unshared = scopedStatusApp(false)
    await status({ device_id: 'selected' }).expect(200)
    await status({ connection_id: 'chosen-engine' }).expect(200)
    await status({ connection_id: 'chosen-engine', device_id: 'disabled' }).expect(200)
    await status({ connection_id: 'unknown-engine', device_id: 'selected' }).expect(404)
    await unshared.status({ connection_id: 'chosen-engine', device_id: 'selected' }).expect(200)
    state.fail.add('selected')
    const offline = await status({ connection_id: 'chosen-engine', device_id: 'selected' }).expect(200)
    expect(offline.body.devices).toMatchObject([{ device_id: 'selected', online: false }])
    expect(seal).not.toHaveBeenCalled()
    expect(unshared.seal).not.toHaveBeenCalled()
    expect(fetchMock.mock.calls.map(args => String(args[0]))).not.toContain('https://chosen.test/v1/devices/probe')
  })
})

describe('device health through unified Device', () => {
  it.each(['local', 'remote'])('returns the selected %s while the bulk status waits on another device', async selected => {
    add('local'); add('remote', 'http'); add('slow', 'http')
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    state.beforeProbe.set('slow', () => { started.resolve(); return release.promise })
    const api = request(app())
    const bulk = api.post('/status').send({}).then(result => result)
    await started.promise
    state.calls = []
    fetchMock.mockClear()
    try {
      // Release any erroneous sibling probe from the selected request, then assert it was never started.
      state.beforeProbe.delete('slow')
      const result = await api.post('/status').send({ device_id: selected })
      expect(result.status).toBe(200)
      expect(result.body.devices.map((item: { device_id: string }) => item.device_id)).toEqual([selected])
      expect(state.calls).toEqual(selected === 'local' ? [] : ['remote'])
      expect(result.body.engine_reachable).toBeNull()
      expect(fetchMock).toHaveBeenCalledTimes(selected === 'local' ? 1 : 0)
      if (selected === 'local') expect(result.body.devices[0]).toMatchObject({ local_capability: { product_available: true } })
      else expect(result.body.devices[0]).toMatchObject({ online: true })
    } finally {
      release.resolve()
      expect((await bulk).body.devices).toHaveLength(3)
    }
  })

  it('does not probe a disabled or unknown selected device and rejects malformed filters', async () => {
    add('remote', 'http'); add('disabled', 'http', false)
    const api = request(app())
    for (const device_id of ['disabled', 'unknown']) {
      const result = await api.post('/status').send({ device_id }).expect(200)
      expect(result.body.devices).toEqual([])
    }
    for (const device_id of ['', ' ', null, ['remote']]) {
      await api.post('/status').send({ device_id }).expect(400)
    }
    expect(state.calls).toEqual([])
  })

  it('probes local and HTTP using the same interface', async () => {
    add('local'); add('remote', 'http')
    const result = await request(app()).post('/status').send({})
    expect(result.status).toBe(200)
    expect(result.body.devices.map((item: { online: boolean | null }) => item.online)).toEqual([null, true])
    // Local availability comes from the ENGINE's declaration, not a direct probe.
    expect(state.calls).toEqual(['remote'])
    expect(result.body.devices[0]).toMatchObject({ type: 'local', online: null, local_capability: { state: 'enabled', available: true } })
    expect(result.body.local_devices).toMatchObject({ allowed: true, runtime_bound: true, available: true })
    expect(result.body.engine_reachable).toBe(true)
  })
  it.each(['unauthorized', 'transport'])('engine %s never makes healthy devices offline', async reason => {
    add('local'); add('remote', 'http')
    state.agents.mockRejectedValue(reason === 'unauthorized' ? new EngineError('UNAUTHORIZED', 'invalid', 401) : new TransportError('offline'))
    fetchMock.mockImplementationOnce(async () => reason === 'unauthorized'
      ? new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 })
      : Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })))
    const result = await request(app()).post('/status').send({})
    // An anonymous-identity 401 still proves the engine process is alive; only transport loss is unreachable.
    expect(result.body.engine_reachable).toBe(reason !== 'transport')
    expect(result.body.devices.map((item: { online: boolean | null }) => item.online)).toEqual([null, true])
  })
  it('disables Local on binding loss and recovers only when the authenticated declaration is fully available', async () => {
    add('local'); add('remote', 'http')
    for (const [facts, usable] of [
      [engineDeclaration.local_devices, true],
      [{ allowed: true, runtime_bound: true, available: false }, false],
      [{ allowed: true, runtime_bound: false, available: false }, false],
      [engineDeclaration.local_devices, true],
    ] as const) {
      fetchMock.mockImplementation(async () => Response.json({ ...engineDeclaration, local_devices: facts }))
      const result = await request(app()).post('/status').send({})
      expect(result.status).toBe(200)
      const capability = { ...facts, state: usable ? 'enabled' : 'disabled', product_available: usable }
      expect(result.body.local_devices).toEqual(capability)
      expect(result.body.devices[0]).toMatchObject({ online: null, local_capability: capability })
      expect(result.body.devices[1]).toMatchObject({ device_id: 'remote', online: true })
    }
    expect(state.calls).toEqual(['remote', 'remote', 'remote', 'remote'])
  })
  it('isolates a failing device and reports real capabilities', async () => {
    add('bad', 'http'); add('ok', 'http'); state.fail.add('bad')
    const result = await request(app()).post('/status').send({})
    expect(result.body.devices[0]).toMatchObject({ online: false, error: 'device offline' })
    expect(result.body.devices[1]).toMatchObject({
      online: true,
      capabilities: { protocol_version: 10, os: 'windows', shell: 'powershell.exe', shell_syntax: 'Declared PowerShell syntax; no &&' },
      system_info: { os: 'windows', shell: 'powershell.exe', shell_syntax: 'Declared PowerShell syntax; no &&' },
    })
  })
  it('does not drop order or devices beyond the concurrency limit', async () => {
    for (let i = 0; i < 33; i++) add(String(i), 'http')
    const result = await request(app()).post('/status').send({})
    expect(result.body.devices).toHaveLength(33)
    expect(state.calls).toHaveLength(33)
  })
  it('disabled devices are not probed, unsupported kinds are not passed to engine', async () => {
    add('disabled', 'local', false); add('cloud', 'virtualfs')
    const result = await request(app()).post('/status').send({})
    expect(state.calls).toEqual(['cloud'])
    expect(result.body.devices[0]).toMatchObject({ online: false })
  })
  it('empty catalogue still reports authenticated engine reachability', async () => {
    const body = (await request(app()).post('/status').send({})).body
    expect(body.devices).toEqual([])
    expect(body.engine_reachable).toBe(true)
    expect(body.local_devices).toMatchObject({ available: true })
  })
  it('retains independent device facts and safe diagnostics when anonymous liveness fails', async () => {
    fetchMock.mockImplementationOnce(async () => { throw new TypeError('contract broken / secret') })
    const response = await request(app()).post('/status').send({})
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ engine_reachable: null, engine_error_code: 'ENGINE_LIVENESS_READ_FAILED', local_devices: { state: 'enabled' } })
    expect(JSON.stringify(response.body)).not.toContain('secret')
  })
  it.each([401, 403, 503, 'transport', 'wrong-product', 'missing-declaration', 'disabled'] as const)('preserves Local %s classification through status and recovers independently of HTTP devices', async failure => {
    add('local'); add('remote', 'http')
    fetchMock.mockImplementation(async (_url?: unknown, init?: RequestInit) => {
      if (!new Headers(init?.headers).has('authorization')) return new Response('', { status: 401 })
      if (failure === 'transport') throw new TypeError('fetch failed')
      if (failure === 'wrong-product') return Response.json({ ...engineDeclaration, product_id: 'wrong' })
      if (failure === 'missing-declaration') { const { local_devices: _cap, ...rest } = engineDeclaration; return Response.json(rest) }
      if (failure === 'disabled') return Response.json({ ...engineDeclaration, local_devices: { allowed: false, runtime_bound: false, available: false } })
      return new Response('', { status: failure })
    })
    const response = await request(app()).post('/status').send({})
    expect(response.status).toBe(200)
    const capability = response.body.local_devices
    expect(capability.state).toBe(failure === 'transport' ? 'unreachable' : failure === 'missing-declaration' ? 'unknown' : failure === 'disabled' ? 'disabled' : 'error')
    expect(capability.allowed).toBe(failure === 'disabled' ? false : null)
    expect(capability.product_available).toBe(failure === 'disabled' ? false : null)
    expect(response.body.devices[0]).toMatchObject({ online: null, local_capability: capability })
    expect(response.body.devices[1].online).toBe(true)
    expect(state.calls).toEqual(['remote'])
    fetchMock.mockImplementation(async () => Response.json(engineDeclaration))
    const recovered = await request(app()).post('/status').send({})
    expect(recovered.body.devices[0]).toMatchObject({ online: null, local_capability: { state: 'enabled', product_available: true } })
    expect(recovered.body.devices[1].online).toBe(true)
  })
})
describe('single-device test and catalogue', () => {
  it.each(['local', 'http'])('tests %s device directly', async type => {
    add('d', type)
    const result = await request(app()).post('/test').send({ id: 'd' })
    expect(result.body).toMatchObject({ ok: true, capabilities: { device_id: 'd', shell: 'powershell.exe', shell_syntax: 'Declared PowerShell syntax; no &&' } })
    expect(state.agents).not.toHaveBeenCalled()
  })
  it('missing identity is rejected before any device operation', async () => {
    expect((await request(app()).post('/test').send({ id: 'missing' })).status).toBe(404)
    expect(state.calls).toEqual([])
  })
  it('list is owned product catalogue without engine or device calls', async () => {
    add('d')
    expect((await request(app()).post('/list').send({})).body.devices).toEqual(state.items)
    expect(state.calls).toEqual([])
    expect(state.agents).not.toHaveBeenCalled()
  })
})
