import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

/** Read the local cross-architecture Electron zip and compare its optional pinned digest. */
export async function verifyCachedElectronZip(cached, expectedSha256) {
  if (expectedSha256 !== undefined && (typeof expectedSha256 !== 'string' || expectedSha256.length !== 64 || !/^[0-9a-f]{64}$/i.test(expectedSha256))) {
    throw new Error('Electron SHA-256 摘要必须是 64 位十六进制');
  }
  const actual = createHash('sha256').update(await readFile(cached)).digest('hex');
  if (expectedSha256 === undefined) return { actual, verified: false };
  if (actual !== expectedSha256.toLowerCase()) throw new Error('缓存的 Electron 分发 SHA-256 校验失败');
  return { actual, verified: true };
}
