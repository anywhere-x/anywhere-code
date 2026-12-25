import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TransportError } from '@anywhere-x/engine-sdk'
import type { DeviceDetail } from './device-resolver'
const state = vi.hoisted(() => ({ calls: [] as string[], fail: new Set<string>(), active: 0, maxActive: 0, agents: vi.fn(), shellFacts: { shell: '/bin/sh', shell_syntax: 'Runtime POSIX syntax' } }))
const identityState = vi.hoisted(() => ({
  connection: undefined as EngineConnectionRecord | undefined,
  bound: undefined as EngineConnectionRecord | undefined,
  privateKey: '', storeMissing: false, vaultError: undefined as Error | undefined, hostConfigured: true,
  assertPrincipalCurrent: vi.fn(), vaultReads: 0,
}))
vi.mock('./local-device-runtime', () => ({ productLocalRuntimeScope: () => {
  if (!identityState.hostConfigured) throw Object.assign(new Error('scope required'), { code: 'PERMISSION_DENIED' })
  return { operations: ['file.read'], read_roots: ['/explicit'], write_roots: [], deny_roots: [], allow_unsandboxed: false }
} }))
vi.mock('./engine/request-context', () => ({ currentEngineRequest: () => {
  const connection = identityState.bound ?? identityState.connection
  const principal = { owner_user_id: 'alice', authentication_mode: 'authenticated_user', principal_epoch: '1' }
  return connection ? { principal, context: { connection, principal }, assertPrincipalCurrent: identityState.assertPrincipalCurrent } : undefined
} }))
vi.mock('./engine/backend-context', () => ({ engineBackendServices: () => ({
  store: { connection: (owner: string, id: string) => !identityState.storeMissing && owner === 'alice' && id === identityState.connection?.connection_id ? identityState.connection : undefined },
  vault: { read: () => { identityState.vaultReads++; if (identityState.vaultError) throw identityState.vaultError; return identityState.privateKey } },
}) }))
vi.mock('./device-runtime-client', () => ({
  connectDeviceDetail: (detail: { device_id: string; type: string }) => {
    const probe = async () => {
      state.calls.push(detail.device_id)
      if (!['local', 'http'].includes(detail.type)) throw new Error('unsupported virtualfs')
      state.active++; state.maxActive = Math.max(state.maxActive, state.active)
      await Promise.resolve(); state.active--
      if (state.fail.has(detail.device_id)) throw Object.assign(new Error('device offline'), { code: 'DEVICE_UNAVAILABLE' })
      return { device_id: detail.device_id, os: 'linux' }
    }
    return {
      localCapabilities: async () => ({ ...await probe(), protocol_version: 11, operations: ['file.read'] }),
      capabilities: async () => {
        if (detail.type === 'local') throw new Error('Local IPC does not advertise complete v11 capabilities')
        return { ...await probe(), protocol_version: 11, kind: 'run', ...state.shellFacts }
      },
    }
  },
  terminalDeviceFacts: (device: { localCapabilities(): Promise<unknown> }) => device.localCapabilities(),
}))
vi.mock('./engine/connection', () => ({ engineBaseUrl: () => 'http://127.0.0.1:19199', getClient: () => ({ agents: state.agents, probeDevice: () => { throw new Error('device probing must not use engine') } }), EngineNotRegisteredError: class extends Error {} }))
import { generateKeyPairSync, verify } from 'node:crypto'
import type { EngineConnectionRecord } from './engine/context'
import { currentLocalCapability, ENGINE_PROBE_BATCH_LIMIT, engineReachable, localDeviceCapability, probeDevicesChunked } from './device-probe'
const device = (id: string, type = 'local'): DeviceDetail => ({ device_id: id, name: id, description: '', type, config: { root_path: '/device-root' } })
beforeEach(() => {
  state.calls = []; state.fail.clear(); state.active = 0; state.maxActive = 0; state.agents.mockReset()
  identityState.connection = undefined; identityState.bound = undefined; identityState.privateKey = ''
  identityState.storeMissing = false; identityState.vaultError = undefined; identityState.vaultReads = 0
  identityState.hostConfigured = true
  identityState.assertPrincipalCurrent.mockReset().mockResolvedValue(undefined)
})
describe('unified device probes', () => {
  it('uses actual Local IPC and HTTP Device facts without needing an Engine connection', async () => {
    state.agents.mockRejectedValue(new TransportError('engine offline'))
    const result = await probeDevicesChunked([device('local'), device('remote', 'http')], 'alice')
    expect(result.map(item => item.online)).toEqual([true, true])
    expect(result[0]).toMatchObject({ root_path: '/device-root', system_info: { os: 'linux' }, capabilities: { operations: ['file.read'] } })
    expect(result[0].capabilities).not.toHaveProperty('kind')
    expect(result[0].system_info).not.toHaveProperty('shell')
    expect(state.calls).toEqual(['local', 'remote'])
    expect(state.agents).not.toHaveBeenCalled()
  })
  it('preserves the Local Device failure code without inventing capabilities', async () => {
    state.fail.add('local')
    const [result] = await probeDevicesChunked([device('local')], 'alice')
    expect(result).toEqual({ device_id: 'local', online: false, error: 'device offline', error_code: 'DEVICE_UNAVAILABLE' })
  })
  it.each(['~/.anywhere', '/remote/data'])('reports a retired SSH row as unsupported without probing: %s', async root => {
    const detail = { ...device('ssh', 'ssh'), config: { root_path: root }, sshOwner: 'alice' }
    const [offline] = await probeDevicesChunked([detail], 'alice')
    expect(offline).toMatchObject({ device_id: 'ssh', online: false, error_code: 'DEVICE_UNSUPPORTED' })
    expect(offline).not.toHaveProperty('root_path')
    expect(state.calls).toEqual([])
  })
  it.each([
    { shell: 'C:\\Git\\bin\\bash.exe', shell_syntax: 'Declared Bash/POSIX syntax' },
    { shell: 'powershell.exe', shell_syntax: 'Declared PowerShell syntax' },
    { shell: '', shell_syntax: '' },
  ])('preserves declared HTTP shell facts without adding them to the partial Local probe: $shell', async facts => {
    state.shellFacts = facts
    try {
      const [local, remote] = await probeDevicesChunked([device('local'), device('remote', 'http')], 'alice')
      expect(remote.capabilities).toMatchObject(facts)
      expect(remote.system_info).toMatchObject(facts)
      expect(local.capabilities).not.toHaveProperty('shell')
      expect(local.system_info).not.toHaveProperty('shell_syntax')
    } finally { state.shellFacts = { shell: '/bin/sh', shell_syntax: 'Runtime POSIX syntax' } }
  })
  it('isolates failures and retains input order', async () => {
    state.fail.add('bad')
    const result = await probeDevicesChunked([device('ok'), device('bad', 'http'), device('last')])
    expect(result.map(item => item.online)).toEqual([true, false, true])
    expect(result[1].error).toBe('device offline')
  })
  it('unsupported device kinds fail only themselves without engine fallback', async () => {
    const result = await probeDevicesChunked([device('cloud', 'virtualfs')])
    expect(result).toEqual([{ device_id: 'cloud', online: false, error: 'unsupported virtualfs' }])
  })
  it('does not drop any device across concurrency slices', async () => {
    const details = Array.from({ length: 65 }, (_, index) => device(String(index)))
    const result = await probeDevicesChunked(details)
    expect(result.map(item => item.device_id)).toEqual(details.map(item => item.device_id))
    expect(state.maxActive).toBeLessThanOrEqual(ENGINE_PROBE_BATCH_LIMIT)
  })
})
describe('engine identity endpoint reachability', () => {
  it('uses the current product identity route; the removed route returns 404', async () => {
    const fetchFn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      return new Response('', { status: String(url) === 'http://127.0.0.1:19199/v1/product-identity' ? 401 : 404 });
    });
    vi.stubGlobal('fetch', fetchFn);
    try {
      expect(await engineReachable('alice')).toBe(true);
      expect(fetchFn).toHaveBeenCalledWith('http://127.0.0.1:19199/v1/product-identity', expect.any(Object));
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(state.agents).not.toHaveBeenCalled();
      expect(state.calls).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });
  it('an identity authentication challenge proves process reachability; a failed transport does not', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockRejectedValueOnce(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', fetchFn);
    try {
      expect(await engineReachable()).toBe(true);
      expect(await engineReachable()).toBe(false);
    } finally { vi.unstubAllGlobals(); }
  });
  it('surfaces non-success identity responses and programming failures', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockRejectedValueOnce(new TypeError('contract broken'));
    vi.stubGlobal('fetch', fetchFn);
    try {
      await expect(engineReachable()).rejects.toThrow('engine status 503');
      await expect(engineReachable()).rejects.toThrow('contract broken');
    } finally { vi.unstubAllGlobals(); }
  });
})

describe('authenticated local capability stays separate from anonymous liveness', () => {
  // Store/vault/request scope are fixtures; the JWT signer and SDK identity parser are real.
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const unknown = { state: 'unknown', allowed: null, runtime_bound: null, available: null, product_available: null, error_code: 'ENGINE_CONTEXT_MISSING' }
  function installConnection() {
    identityState.privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    identityState.connection = {
      connection_id: 'selected-connection', owner_user_id: 'alice', name: 'Remote server', kind: 'builtin_local', endpoint: 'http://127.0.0.1:19200',
      product_id: 'selected-product', product_auth_version: '7', product_key_version: '11', connection_revision: '2',
      state: 'active', credential_configured: true, configuration_sharing_allowed: false, local_device_allowed: true, credential_ref: 'fixture-vault-ref',
      principal_scope: 'backend_service', engine_subject: 'persisted-subject', endpoint_policy: 'trusted_host_loopback',
      engine_api_version: '1', client_sdk_version: 'fixture', transport_key_revision: 'fixture', created_at: '', updated_at: '',
    }
  }
  function identity(productId = 'selected-product', allowed = true) {
    return { product_id: productId, product_auth_version: '7', product_key_version: '11', product_revision: '13',
      engine_api_version: '1', supported_transports: ['http'], features: [], local_devices: { allowed, runtime_bound: true, available: allowed } }
  }
  it('reads the selected product with a verifiable JWT at the new route while anonymous 401 grants no capability', async () => {
    installConnection()
    const fetchFn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url) === 'http://127.0.0.1:19200/v1/product-identity' && !new Headers(init?.headers).has('authorization')) {
        return new Response('', { status: 401 })
      }
      if (String(url) !== 'http://127.0.0.1:19200/v1/product-identity') return new Response('', { status: 404 })
      const token = new Headers(init?.headers).get('authorization')!.slice(7)
      const [header, payload, signature] = token.split('.')
      expect(verify('RSA-SHA256', Buffer.from(header + '.' + payload), pair.publicKey, Buffer.from(signature, 'base64url'))).toBe(true)
      expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toMatchObject({ iss: 'selected-product', aud: 'anywhere-engine', product_auth_version: '7', product_key_version: '11' })
      expect(init?.redirect).toBe('error')
      return Response.json(identity())
    })
    vi.stubGlobal('fetch', fetchFn)
    try {
      expect(await engineReachable()).toBe(true)
      expect(await localDeviceCapability()).toEqual({ state: 'enabled', allowed: true, runtime_bound: true, available: true, product_available: true })
      identityState.connection = undefined
      expect(await localDeviceCapability()).toEqual(unknown)
      expect(fetchFn).toHaveBeenCalledTimes(2)
    } finally { vi.unstubAllGlobals() }
  })
  it.each([
    [401, 'error', 'ENGINE_AUTHENTICATION_FAILED'],
    [403, 'error', 'ENGINE_AUTHENTICATION_FAILED'],
    [503, 'error', 'ENGINE_IDENTITY_UNAVAILABLE'],
    ['wrong-product', 'error', 'ENGINE_IDENTITY_INVALID'],
    ['bad-json', 'error', 'ENGINE_IDENTITY_INVALID'],
    ['bad-capability', 'error', 'ENGINE_IDENTITY_INVALID'],
    ['missing-declaration', 'unknown', 'LOCAL_DECLARATION_MISSING'],
    ['transport', 'unreachable', 'ENGINE_UNREACHABLE'],
    ['timeout', 'unreachable', 'ENGINE_UNREACHABLE'],
  ] as const)('classifies authenticated failure %s without inventing disabled, then recovers', async (failure, expectedState, error_code) => {
    installConnection()
    const fetchFn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe('http://127.0.0.1:19200/v1/product-identity')
      expect(new Headers(init?.headers).get('authorization')).toMatch(/^Bearer /)
      if (failure === 'transport') throw new TypeError('fetch failed')
      if (failure === 'timeout') throw new DOMException('timed out', 'TimeoutError')
      if (failure === 'wrong-product') return Response.json(identity('another-product'))
      if (failure === 'bad-json') return new Response('{', { headers: { 'content-type': 'application/json' } })
      if (failure === 'bad-capability') return Response.json({ ...identity(), local_devices: { allowed: 'false' } })
      if (failure === 'missing-declaration') { const { local_devices: _cap, ...rest } = identity(); return Response.json(rest) }
      return new Response('', { status: failure })
    })
    vi.stubGlobal('fetch', fetchFn)
    try {
      expect(await localDeviceCapability()).toEqual({ state: expectedState, allowed: null, runtime_bound: null, available: null, product_available: null, error_code })
      expect(fetchFn).toHaveBeenCalledTimes(1)
      fetchFn.mockImplementation(async () => Response.json(identity()))
      expect(await localDeviceCapability()).toEqual({ state: 'enabled', allowed: true, runtime_bound: true, available: true, product_available: true })
    } finally { vi.unstubAllGlobals() }
  })
  it.each(['store', 'vault', 'signing'] as const)('classifies %s failure without contacting engine or exposing secrets, then recovers', async failure => {
    installConnection()
    const privateKey = identityState.privateKey
    if (failure === 'store') identityState.storeMissing = true
    if (failure === 'vault') identityState.vaultError = new Error('secret private key / vault path')
    if (failure === 'signing') identityState.privateKey = 'invalid secret PEM'
    const fetchFn = vi.fn(async () => Response.json(identity()))
    vi.stubGlobal('fetch', fetchFn)
    try {
      expect(await localDeviceCapability()).toEqual({ state: failure === 'store' ? 'unknown' : 'error', allowed: null, runtime_bound: null, available: null, product_available: null,
        error_code: failure === 'store' ? 'ENGINE_CONNECTION_MISSING' : failure === 'vault' ? 'ENGINE_CREDENTIAL_READ_FAILED' : 'ENGINE_SIGNING_FAILED' })
      expect(fetchFn).not.toHaveBeenCalled()
      identityState.storeMissing = false; identityState.vaultError = undefined; identityState.privateKey = privateKey
      expect((await localDeviceCapability()).state).toBe('enabled')
    } finally { vi.unstubAllGlobals() }
  })
  it.each([
    ['verified binding', { allowed: true, runtime_bound: true, available: true }, true],
    ['allowed without a binding', { allowed: true, runtime_bound: false, available: false }, false],
    ['binding lost its channel', { allowed: true, runtime_bound: true, available: false }, false],
    ['deployment disabled Local', { allowed: false, runtime_bound: false, available: false }, false],
    ['unbound declaration reporting available', { allowed: true, runtime_bound: false, available: true }, false],
    ['denied declaration reporting available', { allowed: false, runtime_bound: true, available: true }, false],
  ] as const)('derives embedded product availability from all three facts: %s', async (_name, facts, usable) => {
    installConnection()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...identity(), local_devices: facts })))
    try {
      expect(await localDeviceCapability()).toEqual({
        state: usable ? 'enabled' : 'disabled', ...facts, product_available: usable,
      })
    } finally { vi.unstubAllGlobals() }
  })
  it('projects remote WS eligibility from the independent Local grant and explicit host scope while preserving Engine-host facts', async () => {
    installConnection()
    identityState.connection = { ...identityState.connection!, name: 'Local computer', kind: 'manual_remote', configuration_sharing_allowed: false }
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...identity(), local_devices: { allowed: false, runtime_bound: false, available: false } })))
    try {
      expect(await localDeviceCapability()).toEqual({ state: 'enabled', allowed: false, runtime_bound: false, available: false, product_available: true })
      identityState.connection = { ...identityState.connection!, configuration_sharing_allowed: true, local_device_allowed: false }
      expect(await localDeviceCapability()).toEqual({ state: 'disabled', allowed: false, runtime_bound: false, available: false, product_available: false })
      identityState.connection = { ...identityState.connection!, local_device_allowed: true }
      identityState.hostConfigured = false
      expect((await localDeviceCapability()).product_available).toBe(false)
    } finally { identityState.hostConfigured = true; vi.unstubAllGlobals() }
  })
  it('keeps remote capability unknown when the authenticated Engine omits its declaration', async () => {
    installConnection()
    identityState.connection = { ...identityState.connection!, name: 'Local computer', kind: 'manual_remote', configuration_sharing_allowed: true }
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...identity(), local_devices: undefined })))
    try { expect(await localDeviceCapability()).toEqual({ ...unknown, error_code: 'LOCAL_DECLARATION_MISSING' }) }
    finally { vi.unstubAllGlobals() }
  })
  it.each([
    ['credential version', { product_key_version: '12' }],
    ['connection kind', { kind: 'manual_remote' }],
    ['sharing grant', { configuration_sharing_allowed: true }],
    ['local device grant', { local_device_allowed: false }],
  ] as const)('discards an authenticated capability response after a change in %s', async (_label, changes) => {
    installConnection()
    vi.stubGlobal('fetch', vi.fn(async () => {
      identityState.connection = { ...identityState.connection!, ...changes }
      return Response.json(identity())
    }))
    try { expect(await localDeviceCapability()).toEqual({ ...unknown, error_code: 'ENGINE_CONNECTION_MISSING' }) }
    finally { vi.unstubAllGlobals() }
  })
  it('drops a collected Local verdict when the grant changes before route publication', async () => {
    installConnection()
    identityState.connection = { ...identityState.connection!, kind: 'manual_remote' }
    identityState.bound = identityState.connection
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(identity())))
    try {
      const verdict = await localDeviceCapability()
      expect(verdict).toMatchObject({ state: 'enabled', product_available: true })
      identityState.connection = { ...identityState.connection, local_device_allowed: false }
      expect(currentLocalCapability(verdict)).toEqual({ ...unknown, error_code: 'ENGINE_CONNECTION_MISSING' })
    } finally { vi.unstubAllGlobals() }
  })
  it('does not read a replacement connection or credential under an earlier request capture', async () => {
    installConnection()
    identityState.bound = identityState.connection
    identityState.connection = { ...identityState.connection!, endpoint: 'http://127.0.0.1:19201', connection_revision: '3', credential_ref: 'replacement' }
    const fetchFn = vi.fn(async () => Response.json(identity()))
    vi.stubGlobal('fetch', fetchFn)
    try {
      expect(await localDeviceCapability()).toEqual({ ...unknown, error_code: 'ENGINE_CONNECTION_MISSING' })
      expect(identityState.vaultReads).toBe(0)
      expect(fetchFn).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })
  it('discards an authenticated declaration if the product login expires during the identity read', async () => {
    installConnection()
    let authorized = true
    identityState.assertPrincipalCurrent.mockImplementation(async () => {
      if (!authorized) throw Object.assign(new Error('fixture product authorization expired'), { status: 403, code: 'ENGINE_OWNER_MISMATCH' })
    })
    const fetchFn = vi.fn(async () => { authorized = false; return Response.json(identity()) })
    vi.stubGlobal('fetch', fetchFn)
    try {
      expect(await localDeviceCapability()).toEqual(unknown)
      expect(fetchFn).toHaveBeenCalledOnce()
      expect(identityState.assertPrincipalCurrent).toHaveBeenCalledTimes(2)
    } finally { vi.unstubAllGlobals() }
  })
  it('preserves an authenticated explicit disabled declaration separately from failure fixtures', async () => {
    installConnection()
    const fetchFn = vi.fn(async (url: RequestInfo | URL) => String(url) === 'http://127.0.0.1:19200/v1/product-identity' ? Response.json(identity('selected-product', false)) : new Response('', { status: 404 }))
    vi.stubGlobal('fetch', fetchFn)
    try {
      expect(await localDeviceCapability()).toEqual({ state: 'disabled', allowed: false, runtime_bound: true, available: false, product_available: false })
      expect(fetchFn).toHaveBeenCalledTimes(1)
    } finally { vi.unstubAllGlobals() }
  })
})
