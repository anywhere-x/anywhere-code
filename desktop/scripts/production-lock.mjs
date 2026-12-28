import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { resolveLocalPackageDirectory, packLocalProductionPackages } from './local-package-deps.mjs';

const semver = createRequire(import.meta.url)('semver');
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const packageKey = name => `node_modules/${name}`;
const dependencyFields = ['dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta'];
const sri = /^sha(?:1|256|384|512)-[A-Za-z0-9+/]+={0,2}$/;
const unsupported = detail => new Error(`不支持的生产依赖锁结构：${detail}`);
const isProduction = entry => !entry.dev && !entry.optional && !entry.devOptional;
/** Local packages both installation roots consume from the checkout. Each must be standalone: no
 *  dependencies of its own, so packing it is one tarball and nothing else needs resolving. */
const SHARED_LOCAL_PACKAGES = ['@anywhere-code/local-engine-identity', '@anywhere-code/browser-credential'];

function v3(lock, source) {
  if (lock?.lockfileVersion !== 3 || !lock.packages?.['']) throw unsupported(`${source} 需要 npm v3 lockfile`);
  return lock.packages;
}

function compareDeclarations(a, b, source) {
  for (const field of dependencyFields) {
    if (!isDeepStrictEqual(a[field] ?? {}, b[field] ?? {})) throw unsupported(`${source} 的 ${field} 与锁文件不一致`);
  }
}

function assertRegistry(entry, source) {
  if (!entry?.version || !/^https?:\/\//.test(entry.resolved ?? '') || !sri.test(entry.integrity ?? '') || entry.link) {
    throw unsupported(`${source} 缺少锁定版本、registry URL 或 integrity`);
  }
}

/** The installed dependencies must match the original registry lock, including nested SDK dependencies. */
export async function prepareProductionInstall({ directory, source, manifest, productLock, packed }) {
  const label = manifest.name;
  const lock = structuredClone(productLock);
  const entries = v3(lock, label);
  compareDeclarations(manifest, entries[''], label);
  if (manifest.workspaces || manifest.overrides || Object.keys(manifest.optionalDependencies ?? {}).length ||
      Object.keys(manifest.peerDependencies ?? {}).length) throw unsupported(`${label} 根依赖声明`);
  const packages = new Map(packed.map(entry => [entry.name, entry]));
  const edges = [];
  const outputManifest = { ...manifest, dependencies: { ...manifest.dependencies } };
  for (const [name, descriptor] of Object.entries(manifest.dependencies ?? {})) {
    const key = packageKey(name);
    if (!packages.has(name)) {
      if (descriptor.startsWith('file:') || entries[key]?.link) throw unsupported(`${label} 的未打包本地依赖 ${name}`);
      if (name.startsWith('@anywhere-x/') && (!semver.valid(descriptor) || descriptor !== entries[key]?.version)) {
        throw unsupported(`${label} 的 ${name} 缺少匹配的确切版本`);
      }
      edges.push({ owner: '', name, target: key });
      continue;
    }
    const pack = packages.get(name);
    const link = entries[key];
    const previous = link?.link && entries[link.resolved];
    if (!previous || !descriptor.startsWith('file:') || path.resolve(source, descriptor.slice(5)) !== pack.directory ||
        path.resolve(source, link.resolved) !== pack.directory || previous.version !== pack.manifest.version ||
        !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(pack.integrity ?? '')) {
      throw unsupported(`${label} 的 ${name} 缺少匹配的源链接或 npm pack 完整性`);
    }
    compareDeclarations(pack.manifest, previous, `${label} → ${name}`);
    if (!SHARED_LOCAL_PACKAGES.includes(name) || Object.keys(pack.manifest.dependencies ?? {}).length) {
      throw unsupported(`${label} 只能本地打包独立的共享模块`);
    }
    if (Object.keys(entries).some(location => location.startsWith(`${link.resolved}/`) || location.startsWith(`${key}/`))) {
      throw unsupported(`${label} 的 ${name} 已存在嵌套锁条目`);
    }
    delete entries[link.resolved];
    const pinned = `file:${path.relative(directory, pack.tarball).split(path.sep).join('/')}`;
    outputManifest.dependencies[name] = pinned;
    entries[key] = { ...previous, resolved: pinned, integrity: pack.integrity };
    edges.push({ owner: '', name, target: key });
  }
  if (Object.keys(outputManifest.dependencies).filter(name => packages.has(name)).length !== packages.size) {
    throw unsupported(`${label} 的本地生产闭包与产品锁不一致`);
  }
  entries[''].dependencies = outputManifest.dependencies;
  const localKeys = new Set([...packages.keys()].map(packageKey));
  const expected = new Map();
  for (const [key, entry] of Object.entries(entries)) {
    if (!key.startsWith('node_modules/') || !isProduction(entry) || (entry.link && entries[entry.resolved]?.dev)) continue;
    if (!localKeys.has(key)) assertRegistry(entry, `${label} ${key}`);
    expected.set(key, entry);
  }
  // Verify where each SDK dependency resolves, not just that it exists somewhere.
  for (const [owner, entry] of expected) {
    if (!owner.startsWith('node_modules/@anywhere-x/')) continue;
    for (const [name, range] of Object.entries(entry.dependencies ?? {})) {
      let parent = owner;
      while (parent && !expected.has(parent + '/' + packageKey(name))) {
        const index = parent.lastIndexOf('/node_modules/');
        parent = index < 0 ? '' : parent.slice(0, index);
      }
      const target = parent ? parent + '/' + packageKey(name) : packageKey(name);
      if (!semver.satisfies(expected.get(target)?.version ?? '', range)) {
        throw unsupported(`${label} ${owner} → ${name} 缺少满足 ${range} 的生产锁条目`);
      }
      edges.push({ owner, name, target });
    }
  }
  for (const { owner, name, target } of edges) {
    if (!expected.has(target)) throw unsupported(`${label} ${owner || '根'} → ${name} 缺少生产锁条目 ${target}`);
  }
  const lockFile = path.join(directory, 'package-lock.json');
  await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify(outputManifest, null, 2) + '\n');
  await fs.writeFile(lockFile, JSON.stringify(lock, null, 2) + '\n');
  return { directory, label, lock, expected, edges, packed };
}

export async function verifyProductionTarballs({ packed }) {
  for (const { name, tarball, integrity } of packed) {
    const stat = await fs.lstat(tarball);
    if (!stat.isFile() || `sha512-${createHash('sha512').update(await fs.readFile(tarball)).digest('base64')}` !== integrity) {
      throw new Error(`本地依赖 tarball 完整性校验失败：${name}`);
    }
  }
}

export async function verifyProductionInstall({ directory, label, lock, expected, edges }) {
  const installed = (await readJson(path.join(directory, 'node_modules/.package-lock.json'))).packages;
  for (const { owner, name, target } of edges) {
    const expectedDir = path.join(directory, target);
    let resolved;
    try { resolved = resolveLocalPackageDirectory(name, path.join(directory, owner)); }
    catch (error) { throw new Error(`生产依赖解析不匹配：${label} ${owner || '根'} → ${name}，预期 ${target}`, { cause: error }); }
    if (resolved !== expectedDir) {
      throw new Error(`生产依赖解析不匹配：${label} ${owner || '根'} → ${name}，预期 ${target}，实际 ${path.relative(directory, resolved)}`);
    }
  }
  for (const [key, entry] of expected) {
    const location = path.join(directory, key);
    const result = installed?.[key];
    const metadata = await readJson(path.join(location, 'package.json'));
    const canonical = resolved => resolved?.startsWith('file:') ? path.resolve(directory, resolved.slice(5)) : resolved;
    if (result?.link || result?.version !== entry.version || metadata.version !== entry.version ||
        canonical(result.resolved) !== canonical(entry.resolved) || result.integrity !== entry.integrity ||
        await fs.realpath(location) !== location) {
      throw new Error(`生产依赖锁校验失败：${label} ${key}`);
    }
  }
  // npm can list an omitted dev link's source record in its hidden lock without installing the link.
  const omittedDevSources = new Set(Object.values(lock.packages).filter(entry => entry.link && lock.packages[entry.resolved]?.dev)
    .map(entry => entry.resolved));
  const unexpected = Object.keys(installed ?? {}).filter(key => !expected.has(key) && !omittedDevSources.has(key));
  if (unexpected.length) throw new Error(`生产依赖锁校验失败：${label} 有额外安装节点 ${unexpected.join(', ')}`);
  if (!isDeepStrictEqual(await readJson(path.join(directory, 'package-lock.json')), lock)) {
    throw new Error(`生产依赖锁校验失败：${label} 的临时锁有改动`);
  }
}

/** Both installation roots consume the same standalone local packages and their own registry locks. */
export async function packProductIdentity(product, temporary) {
  const backend = path.join(product, 'backend');
  const packages = await Promise.all(SHARED_LOCAL_PACKAGES.map(async name => {
    const directory = resolveLocalPackageDirectory(name, backend);
    const manifest = await readJson(path.join(directory, 'package.json'));
    return { name, directory, manifest };
  }));
  return packLocalProductionPackages(packages, path.join(temporary, 'local'));
}

export async function installProductionDependencies({ product, appDir, packed, npm }) {
  for (const name of ['desktop', 'backend']) {
    const source = path.join(product, name);
    const directory = name === 'desktop' ? appDir : path.join(appDir, 'backend');
    const manifest = await readJson(path.join(source, 'package.json'));
    if (name === 'desktop') manifest.main = 'desktop/dist/main.js';
    const productLock = await readJson(path.join(source, 'package-lock.json'));
    const install = await prepareProductionInstall({ directory, source, manifest, productLock, packed });
    await verifyProductionTarballs(install);
    npm(['ci', '--omit=dev', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund'], directory);
    await verifyProductionInstall(install);
    npm(['ls', '--all', '--omit=dev', '--omit=optional'], directory);
  }
}
