import path from "node:path";
import { connectLocalDevice, type LocalDevice } from "@anywhere-x/engine-sdk";
import { localDeviceExecutable } from "../src/services/local-device-runtime";

const active = new Set<LocalDevice>();

function contains(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** The scanner reads through the real Rust IPC port. It receives only read
 * operations and the explicit test home, so the native account is never scanned. */
export async function resourceDeviceFixture(input: {
  deviceId: string;
  ownerUserId: string;
  root: string;
  home: string;
  authorizationContextId: string;
}) {
  if (![input.deviceId, input.ownerUserId, input.authorizationContextId].every(value => value.trim())) {
    throw new Error("Resource fixture requires explicit device, authenticated owner and authorization selection");
  }
  const roots = [...new Set([input.root, input.home].map(root => {
    if (!path.isAbsolute(root)) throw new Error("Resource fixture requires absolute roots");
    return path.normalize(root);
  }))];
  const device = await connectLocalDevice({
    executablePath: await localDeviceExecutable(),
    root: input.root,
    deviceId: input.deviceId,
    authContext: { kind: "direct_device", authorization_context_id: input.authorizationContextId },
  });
  try {
    const ready = await device.localCapabilities();
    const canonical = new Map(await Promise.all(roots.map(async root => {
      const stat = await device.files.stat(root);
      if (!stat.exists || stat.type !== "dir") throw new Error("Resource fixture roots must be directories");
      return [root, stat.resolved_path] as const;
    })));
    const allowed = [...canonical.values()];
    const lexical = [...roots, ...allowed];
    const fixtureHome = canonical.get(path.normalize(input.home))!;
    const checked = async (file: string) => {
      const absolute = path.resolve(input.root, file);
      const denied = () => Object.assign(new Error("Resource path is outside the fixture roots"), { code: "PERMISSION_DENIED" });
      if (!lexical.some(root => contains(root, absolute))) throw denied();
      const stat = await device.files.stat(absolute);
      if (!allowed.some(root => contains(root, stat.resolved_path))) throw denied();
      return stat;
    };
    active.add(device);
    return {
      capabilities: async () => ({ os: ready.os, directories: { home: fixtureHome } }),
      files: {
        stat: checked,
        list: async (file: string) => device.files.list((await checked(file)).resolved_path),
        read: async (file: string) => device.files.read((await checked(file)).resolved_path),
      },
    };
  } catch (error) {
    await device.close();
    throw error;
  }
}

export async function closeResourceDeviceFixtures(): Promise<void> {
  const devices = [...active];
  active.clear();
  await Promise.all(devices.map(device => device.close()));
}
