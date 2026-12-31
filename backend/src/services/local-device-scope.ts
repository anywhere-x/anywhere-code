import { posix, win32 } from 'node:path';
import { normalizeDevicePolicy } from '@anywhere-x/device-protocol';
import type { DeviceExecOptions, LocalDevice, OwnerScope } from '@anywhere-x/engine-sdk';
import { absoluteWindowsDevicePath, containsWindowsDevicePath, validWindowsDeviceRoot } from './local-device-windows-path';

const windows = process.platform === 'win32';
const path = windows ? win32 : posix;

export function localDeviceFailure(code: string, message: string, status: number): never {
  throw Object.assign(new Error(message), { code, status, retryable: false });
}

function denied(): never {
  return localDeviceFailure('PERMISSION_DENIED', 'Path is outside the Local Device host scope', 403);
}

function isAbsolutePath(value: unknown): value is string {
  return typeof value === 'string' && (windows ? validWindowsDeviceRoot(value) : path.isAbsolute(value) && !value.includes('\0'));
}

function contains(root: string, target: string, mode: 'allow' | 'deny' = 'allow'): boolean {
  if (windows) return containsWindowsDevicePath(root, target, mode);
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative);
}

function absoluteArgument(root: string, pathname: string): string {
  if (isAbsolutePath(root) && typeof pathname === 'string' && pathname && !pathname.includes('\0')) {
    if (!windows) return path.isAbsolute(pathname) ? pathname : `${root.replace(/\/$/, '')}/${pathname}`;
    const target = absoluteWindowsDevicePath(root, pathname);
    if (target !== undefined) return target;
  }
  return localDeviceFailure('INVALID_ARGUMENT', 'Local file access requires a valid work root and path', 400);
}

function denialPath(value: string): string {
  // Existing names come from Device stat. Also match case variants of as-yet absent names on macOS.
  return process.platform === 'darwin' ? value.normalize('NFC').toLowerCase() : value;
}

type Access = 'read' | 'write';
type Target = 'resolved' | 'entry' | 'subtree' | 'directory';

/** Authorization belongs to the product caller. Its stat and file dispatches are separate operations. */
export class LocalDeviceScope {
  private constructor(
    readonly operations: ReadonlySet<string>,
    private readonly roots: Record<Access, readonly string[]>,
    private readonly deniedRoots: readonly string[],
    private readonly allowUnsandboxed: boolean,
  ) {}

  static validate(scope: OwnerScope): void {
    if (!Array.isArray(scope.operations) || !scope.operations.length
      || !scope.operations.every(operation => typeof operation === 'string' && operation.length > 0)
      || typeof scope.allow_unsandboxed !== 'boolean'
      || ![scope.read_roots, scope.write_roots, scope.deny_roots].every(roots => Array.isArray(roots) && roots.every(isAbsolutePath))) {
      localDeviceFailure('INVALID_ARGUMENT', 'Local Device requires an explicit host scope', 400);
    }
  }

  static async bind(scope: OwnerScope, device: LocalDevice): Promise<LocalDeviceScope> {
    const declarations = new Map<string, Promise<Awaited<ReturnType<LocalDevice['files']['stat']>>>>();
    const stat = (root: string) => {
      let lookup = declarations.get(root);
      if (!lookup) {
        lookup = device.files.stat(root);
        declarations.set(root, lookup);
      }
      return lookup;
    };
    const allows = async (values: string[]) => !windows && values.includes('/') ? ['/'] : Promise.all(values.map(async root => {
      const facts = await stat(root);
      if (!facts.exists || facts.type !== 'dir' || !isAbsolutePath(facts.resolved_path)) {
        localDeviceFailure('INVALID_ARGUMENT', 'An allowed Local Device root must be an existing directory', 400);
      }
      return facts.resolved_path;
    }));
    const [read, write, denials] = await Promise.all([
      allows(scope.read_roots), allows(scope.write_roots),
      Promise.all(scope.deny_roots.map(async root => [root, (await stat(root)).resolved_path])),
    ]);
    if (windows && denials.flat().some(root => !isAbsolutePath(root))) {
      localDeviceFailure('INVALID_ARGUMENT', 'A denied Local Device root requires an absolute native path', 400);
    }
    return new LocalDeviceScope(new Set(scope.operations), { read, write }, [...new Set(denials.flat())],
      scope.allow_unsandboxed);
  }

  joinEntry(parent: string, name: string): string {
    return path.join(parent, name);
  }

  hasPaths(access: Access): boolean {
    return this.roots[access].length > 0;
  }

  /**
   * True when `target` lies on a volume the scope authorizes in full for `access`, with no denied
   * roots. This is the platform-neutral meaning of a full-volume scope: POSIX grants `/`, Windows
   * grants the volume root (for example `C:\\`) for that volume only; other volumes remain outside
   * the scope. A Windows volume root is a valid authorization root even though it can never be a
   * sandbox write root; that limitation belongs to the sandboxed-request path, not to authorization.
   */
  coversHost(access: Access, target: string): boolean {
    if (this.deniedRoots.length) return false;
    if (!windows) return this.roots[access].includes('/');
    const volume = path.parse(target).root;
    return !!volume && this.roots[access].some(root => path.parse(root).root === root && contains(root, target));
  }

  /** Sandbox path expansion only: POSIX `/` leaves nothing for the sandbox to narrow. */
  isUnrestricted(access: Access): boolean {
    return !windows && this.roots[access].includes('/') && this.deniedRoots.length === 0;
  }

  isDenied(target: string, subtree = false): boolean {
    if (windows && !isAbsolutePath(target)) return true;
    const candidate = denialPath(target);
    return this.deniedRoots.some(root => {
      const blocked = denialPath(root);
      return contains(blocked, candidate, 'deny') || (subtree && contains(candidate, blocked, 'deny'));
    });
  }

  private check(access: Access, target: string, subtree = false): void {
    if (this.isDenied(target, subtree) || !this.roots[access].some(root => contains(root, target))) denied();
  }

  private async checkSpelling(device: LocalDevice, target: string, subtree = false): Promise<void> {
    if (this.isDenied(target, subtree)) denied();
    // A link within a denied directory cannot make a traversal through it authorized.
    if (this.deniedRoots.length === 0) return;
    for (let parent = path.dirname(target); parent !== path.dirname(parent); parent = path.dirname(parent)) {
      if (this.isDenied(parent) || this.isDenied((await device.files.stat(parent)).resolved_path)) denied();
    }
  }

  /** Before authorizing a path, request metadata only. Hashing also reads the file. */
  async stat(device: LocalDevice, pathname: string, options?: { root?: string; withHash?: boolean }) {
    if (!this.hasPaths('read')) denied();
    if (this.isUnrestricted('read')) return device.files.stat(pathname, options);
    const target = absoluteArgument(options?.root ?? device.root, pathname);
    await this.checkSpelling(device, target);
    const facts = await device.files.stat(target);
    this.check('read', facts.resolved_path);
    if (!facts.exists || facts.type !== 'file' || options?.withHash !== true) return facts;
    const hashed = await device.files.stat(facts.resolved_path, options);
    this.check('read', hashed.resolved_path);
    return hashed;
  }

  async target(device: LocalDevice, access: Access, pathname: string, root: string, kind: Target = 'resolved'): Promise<string> {
    if (!this.hasPaths(access)) denied();
    const target = absoluteArgument(root, pathname);
    const subtree = kind === 'subtree';
    await this.checkSpelling(device, target, subtree);
    if (kind === 'resolved' || kind === 'directory') {
      const facts = await device.files.stat(target);
      this.check(access, facts.resolved_path);
      if (kind === 'resolved' || facts.exists) return facts.resolved_path;
    }
    // Entry operations resolve the parent only. In particular a dangling leaf link remains occupied for createNew.
    const trailingSeparator = windows ? /[\\/]+$/ : /\/+$/;
    const entry = target.replace(trailingSeparator, '');
    const name = path.basename(entry);
    if (!name || name === '.' || name === '..' || (kind === 'entry' && trailingSeparator.test(pathname))) {
      return localDeviceFailure('INVALID_ARGUMENT', 'Local mutation requires a named entry', 400);
    }
    const parent = await device.files.stat(path.dirname(entry));
    const selected = path.join(parent.resolved_path, name);
    this.check(access, selected, subtree);
    return selected;
  }

  async command(device: LocalDevice, options: DeviceExecOptions = {}): Promise<DeviceExecOptions> {
    const policy = normalizeDevicePolicy(options);
    const unsandboxed = !policy.apply_sandbox || policy.outside_sandbox;
    if (unsandboxed) {
      // Unsandboxed execution is in scope only when the host scope grants the whole host
      // (the volume holding the device root on Windows, `/` on POSIX), allows unsandboxed
      // execution and denies nothing. Exec and terminal follow the same rule on every platform;
      // the launch channel is not part of authorization.
      if (!this.allowUnsandboxed || !this.coversHost('write', device.root)) {
        return localDeviceFailure('PERMISSION_DENIED', 'Unsandboxed execution is outside the Local Device host scope', 403);
      }
    }
    const cwd = options.cwd === undefined ? device.root
      : windows ? absoluteArgument(device.root, options.cwd) : path.resolve(device.root, options.cwd);
    if (unsandboxed && this.isUnrestricted('read')) return options;
    const approvedCwd = await this.target(device, 'read', cwd, device.root);
    if (!policy.apply_sandbox) return { ...options, cwd: approvedCwd };
    if (policy.outside_sandbox || (this.isUnrestricted('write') && !this.deniedRoots.length)) {
      return { ...options, cwd: approvedCwd };
    }
    if (windows) {
      const paths = policy.sandbox_paths;
      // The launcher refuses write exclusions independently. Do not expand
      // one into an allowance or hide it as an ignored read exclusion.
      if (paths?.write_denied?.length) return { ...options, cwd: approvedCwd };
      const writable = await Promise.all((paths?.writable ?? []).map(async value => {
        if (value === '*') denied();
        const spelling = absoluteArgument(device.root, value);
        await this.checkSpelling(device, spelling, true);
        const facts = await device.files.stat(spelling);
        this.check('write', facts.resolved_path, true);
        if (!facts.exists || facts.type !== 'dir') {
          return localDeviceFailure('NOT_A_DIRECTORY', 'A Local sandbox write root must be a directory', 400);
        }
        // Keep the lexical spelling for Rust's no-reparse-point validation.
        return spelling;
      }));
      return { ...options, cwd: approvedCwd, sandbox_paths: { ...paths, writable } };
    }
    const paths = policy.sandbox_paths;
    const requested = paths?.writable ?? [];
    if (requested.includes('*')) denied();
    const writable = await Promise.all(requested.map(value => this.target(device, 'write', value, device.root)));
    return {
      ...options, cwd: approvedCwd,
      sandbox_paths: { ...paths, writable, read_denied: [...new Set([...(paths?.read_denied ?? []), ...this.deniedRoots])] },
    };
  }
}
