import { win32 } from 'node:path';

const drivePath = /^[a-z]:\\/i;
const verbatim = '\\\\?\\';
const reservedName = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/i;

function validComponents(value: string): boolean {
  return value.split('\\').every(component => {
    if (component === '.' || component === '..') return true;
    return !Array.from(component).some(char => char.charCodeAt(0) < 32 || '<>:"|?*'.includes(char))
      && !/[. ]$/.test(component) && !reservedName.test(component);
  });
}

function plainDrivePath(value: string): string | undefined {
  const plain = value.startsWith(verbatim) ? value.slice(verbatim.length) : value;
  if (!drivePath.test(plain) || !validComponents(plain.slice(3))) return undefined;
  return plain[0].toUpperCase() + plain.slice(1);
}

export function validWindowsDeviceRoot(value: string): boolean {
  return plainDrivePath(value.replaceAll('/', '\\')) !== undefined;
}

export function absoluteWindowsDevicePath(root: string, pathname: string): string | undefined {
  if (!validWindowsDeviceRoot(root) || !pathname) return undefined;
  const native = pathname.replaceAll('/', '\\');
  if (plainDrivePath(native) !== undefined) return native;
  if (native.startsWith('\\') || !validComponents(native)) return undefined;
  // Leave traversal and junction resolution to Device stat on the target host.
  return root.replaceAll('/', '\\').replace(/\\+$/, '') + '\\' + native;
}

export function containsWindowsDevicePath(root: string, target: string, mode: 'allow' | 'deny' = 'allow'): boolean {
  const normalize = (value: string) => {
    const plain = plainDrivePath(value.replaceAll('/', '\\'));
    return plain === undefined ? undefined : win32.normalize(plain).replace(/\\+$/, '');
  };
  let parent = normalize(root);
  let child = normalize(target);
  if (parent === undefined || child === undefined) return false;
  // Device stat provides the on-disk spelling for grants. A global case fold
  // would merge distinct directories on a case-sensitive NTFS subtree.
  if (mode === 'deny') {
    parent = parent.toUpperCase();
    child = child.toUpperCase();
  }
  return child === parent || child.startsWith(parent + '\\');
}
