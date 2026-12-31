import { expect, it } from 'vitest';
import type { LocalDevice, OwnerScope } from '@anywhere-x/engine-sdk';
import { LocalDeviceScope } from './local-device-scope';

const scope = (read: string[], write: string[], deny: string[] = []): OwnerScope => ({
  operations: ['exec', 'terminal.open'], read_roots: read, write_roots: write, deny_roots: deny, allow_unsandboxed: true,
});

function fakeDevice(resolved: Record<string, string>): LocalDevice {
  return {
    files: {
      stat: async (pathname: string) => ({
        exists: true, type: 'dir', resolved_path: resolved[pathname] ?? pathname,
      }),
    },
  } as unknown as LocalDevice;
}

it.runIf(process.platform === 'win32')('coversHost grants only the authorized volume root and rejects other spellings', async () => {
  const bound = await LocalDeviceScope.bind(scope(['C:\\'], ['C:\\']), fakeDevice({}));
  expect(bound.coversHost('write', 'C:\\work\\project')).toBe(true);
  expect(bound.coversHost('write', 'c:\\work')).toBe(true);
  expect(bound.coversHost('write', 'C:/work')).toBe(true);
  expect(bound.coversHost('write', 'C:\\work\\..\\other')).toBe(true);
  expect(bound.coversHost('write', 'D:\\work')).toBe(false);
  expect(bound.coversHost('write', '\\\\?\\D:\\work')).toBe(false);
  expect(bound.coversHost('write', '\\\\server\\share')).toBe(false);
  expect(bound.coversHost('write', 'C:work')).toBe(false);
  expect(bound.coversHost('write', '\\work')).toBe(false);
  expect(bound.coversHost('write', 'C:\\work\\..\\..\\D:\\x')).toBe(false);

  const denied = await LocalDeviceScope.bind(scope(['C:\\'], ['C:\\'], ['C:\\denied']), fakeDevice({ 'C:\\denied': 'C:\\denied' }));
  expect(denied.coversHost('write', 'C:\\work')).toBe(false);

  const subdir = await LocalDeviceScope.bind(scope(['C:\\work'], ['C:\\work']), fakeDevice({}));
  expect(subdir.coversHost('write', 'C:\\work')).toBe(false);
  expect(subdir.coversHost('write', 'C:\\work\\project')).toBe(false);
});
