import { describe, expect, it } from 'vitest';
import { absoluteWindowsDevicePath, containsWindowsDevicePath, validWindowsDeviceRoot } from './local-device-windows-path';

const path = String.raw;

describe('Windows Local Device path scope', () => {
  it('requires a drive-absolute root and rejects other namespaces and named streams', () => {
    expect(validWindowsDeviceRoot(path`C:\workspace`)).toBe(true);
    expect(validWindowsDeviceRoot(path`\\?\c:\workspace`)).toBe(true);
    for (const value of ['/', '/workspace', path`\workspace`, 'C:workspace', path`\\.\pipe\work`,
      path`\\server\share\work`, path`\\?\UNC\server\share\work`, path`\\?\GLOBALROOT\Device`,
      path`C:\workspace\archive:stream`, path`C:\workspace\NUL.txt`, 'C:\\workspace\\bad\0name']) {
      expect(validWindowsDeviceRoot(value), value).toBe(false);
    }
  });

  it('joins relative paths without rewriting a native path before Device stat', () => {
    const root = path`\\?\C:\workspace`;
    expect(absoluteWindowsDevicePath(root, 'folder/item')).toBe(path`\\?\C:\workspace\folder\item`);
    expect(absoluteWindowsDevicePath(root, path`folder\..\item`)).toBe(path`\\?\C:\workspace\folder\..\item`);
    expect(absoluteWindowsDevicePath(root, path`D:\item`)).toBe(path`D:\item`);
    expect(absoluteWindowsDevicePath(root, 'D:item')).toBeUndefined();
    expect(absoluteWindowsDevicePath(root, '/item')).toBeUndefined();
  });

  it('confines an explicit drive root to its own volume', () => {
    expect(containsWindowsDevicePath('C:\\', path`\\?\c:\Windows`, 'deny')).toBe(true);
    expect(containsWindowsDevicePath('C:\\', path`D:\Windows`, 'deny')).toBe(false);
    expect(absoluteWindowsDevicePath('C:\\', 'Windows')).toBe(path`C:\Windows`);
    expect(absoluteWindowsDevicePath(path`\\?\C:\workspace`, 'D:/')).toBe('D:\\');
  });

  it('compares canonical paths by volume and real directory components', () => {
    const scope = path`C:\workspace`;
    expect(containsWindowsDevicePath(scope, path`\\?\c:\workspace\item`)).toBe(true);
    expect(containsWindowsDevicePath(scope, path`C:\workspace2\item`)).toBe(false);
    expect(containsWindowsDevicePath(scope, path`D:\workspace\item`)).toBe(false);
    expect(containsWindowsDevicePath(scope, path`C:\WORKSPACE\item`)).toBe(false);
    expect(containsWindowsDevicePath(scope, path`C:\WORKSPACE\item`, 'deny')).toBe(true);
    expect(containsWindowsDevicePath(scope, path`C:\workspace\..\other`)).toBe(false);
  });
});
