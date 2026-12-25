import path from "node:path";
import { pathToFileURL } from "node:url";

export const deviceProtocolFixtureUrl = pathToFileURL(require.resolve("@anywhere-x/device-protocol/v11")).href;

/** Source written into synthetic published archives. Only the management tests' loopback v11 calls are served. */
export function releasedDeviceEndpointSource(scratch: string, liveDigest?: string): string {
  if (!path.isAbsolute(scratch)) throw new Error("Expected an absolute fixture root");
  return `import { createServer } from 'node:https';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertDeviceRequestV11, DEVICE_CONTRACT_DIGEST, DEVICE_OPERATIONS_V11, requestFingerprint } from ${JSON.stringify(deviceProtocolFixtureUrl)};
export { DEVICE_OPERATIONS_V11 };
const scratch = ${JSON.stringify(scratch)};
const liveDigest = ${JSON.stringify(liveDigest)} ?? DEVICE_CONTRACT_DIGEST;
const contains = (directory, target) => target === directory || target.startsWith(directory.endsWith(path.sep) ? directory : directory + path.sep);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function createDeviceRuntime(options) {
  const { deviceId, credential, scope, runtimeStorageRegistryDir } = options;
  const runtimeInstance = randomUUID();
  const identity = { protocol_version: 11, device_id: deviceId, runtime_instance_id: runtimeInstance, contract_digest: liveDigest };
  const denied = target => scope.deny_roots.some(root => contains(root, target))
    || (runtimeStorageRegistryDir && target.split(path.sep).includes('.anywhere-device-runtime'));
  async function localFile(params, operation) {
    const lexical = path.resolve(params.root, params.path);
    if (!contains(scratch, lexical) || denied(lexical)) return undefined;
    const canonical = operation === 'file.read'
      ? await realpath(lexical)
      : path.join(await realpath(path.dirname(lexical)), path.basename(lexical));
    const scopeRoots = operation === 'file.read' ? scope.read_roots : scope.write_roots;
    if (!contains(scratch, canonical) || denied(canonical) || !scopeRoots.some(root => contains(root, canonical))) return undefined;
    return canonical;
  }
  const server = createServer(options.tls, async (req, res) => {
    const send = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (req.method === 'GET' && req.url === '/v1/device/identity') return send(identity);
    if (req.method !== 'POST' || req.url !== '/v1/device') return send({}, 404);
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65536) return send({}, 413);
        chunks.push(chunk);
      }
      const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assertDeviceRequestV11(request);
      const { operation, params, authorization } = request;
      const receipt = { device_id: deviceId, runtime_instance_id: runtimeInstance, request_id: request.request_id,
        operation, request_fingerprint: requestFingerprint(request) };
      const reject = code => send({ ...receipt, state: 'rejected', result_certainty: 'not_executed', error: { code, detail: 'Fixture request denied' } });
      const complete = result => send({ ...receipt, state: 'completed', result_certainty: 'known', result });
      if (authorization.device_auth?.credential !== credential) return reject('CREDENTIAL_INVALID');
      if (request.device_id !== deviceId || (request.runtime_instance_id && request.runtime_instance_id !== runtimeInstance)) {
        return reject('RUNTIME_INSTANCE_MISMATCH');
      }
      if (!scope.operations.includes(operation)) return reject('PERMISSION_DENIED');
      if (operation === 'capabilities') {
        const now = Date.now();
        return complete({ ...identity, contract_digest: DEVICE_CONTRACT_DIGEST,
          runtime_version: '0.0.0-fixture',
          os: process.platform, arch: process.arch, shell: '/bin/sh', directories: {},
          directory_status: { home: 'unknown', tmp: 'unknown', desktop: 'unknown', downloads: 'unknown',
            documents: 'unknown', pictures: 'unknown', music: 'unknown', movies: 'unknown' },
          sandbox: 'none', sandbox_reason: 'Management test endpoint', scan_no_follow_symlinks: false, request_dedupe: false,
          admission_clock: { domain: 'device_runtime_monotonic', clock_id: runtimeInstance, sample_id: randomUUID(),
            runtime_instance_id: runtimeInstance, probe_request_id: request.request_id,
            device_sent_at: new Date(now).toISOString(), sample_expires_at: new Date(now + 300000).toISOString(), precision_ms: 1,
            max_rate_error_ppm: 1000, default_admission_horizon_ms: 30000, max_admission_horizon_ms: 300000 } });
      }
      if (operation === 'file.read' || operation === 'file.write') {
        const file = await localFile(params, operation);
        if (!file) return reject('PERMISSION_DENIED');
        if (operation === 'file.read') {
          const bytes = await readFile(file);
          const part = bytes.subarray(params.offset, params.length === undefined ? undefined : params.offset + params.length);
          const next = params.offset + part.length;
          return complete({ delivery: 'inline', size: bytes.length, byte_length: part.length, offset: params.offset,
            next_offset: next, eof: next >= bytes.length, data_b64: part.toString('base64'), content_hash: sha256(bytes) });
        }
        const bytes = Buffer.from(params.data_b64, 'base64');
        // The fixture only needs to create a workspace file. Never follow a preexisting output entry.
        await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
        return complete({ ok: true, size: bytes.length, content_hash: sha256(bytes), modified_at: new Date().toISOString() });
      }
      if (operation === 'exec') {
        if (denied(params.cwd) || !contains(scratch, params.cwd) || !scope.allow_unsandboxed || params.policy.apply_sandbox) {
          return reject('PERMISSION_DENIED');
        }
        // A single canned success for the manager's unconfined probe. No fixture request runs a command.
        if (params.command === 'true') return complete({ outcome: 'completed', output: '', exit_code: 0,
          truncated: false, timed_out: false, backgrounded: false });
      }
      return reject('DEVICE_UNSUPPORTED');
    } catch (error) {
      console.error('Released Device fixture request failed:', error?.code ?? error?.name);
      return send({}, 400);
    }
  });
  return {
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      // Honor the caller's bind address so the same address and port conflict on macOS.
      // The persistent suite's existing preload maps wildcard binds to loopback.
      server.listen({ host: options.host, port: options.port }, () => { server.off('error', reject); resolve(); });
    }),
    close: () => new Promise((resolve, reject) => {
      if (!server.listening) return resolve();
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
`;
}
