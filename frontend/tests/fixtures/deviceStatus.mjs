/** A fully available embedded Local capability for UI fixtures. */
export function createEnabledLocalCapability() {
  return { state: 'enabled', allowed: true, runtime_bound: true, available: true, product_available: true };
}

/** Explicit Local types receive capability facts, never fabricated physical liveness.
 * HTTP entries (including offline failures) retain their probe facts unchanged. */
export function createDeviceStatusFixture(devices) {
  const local = devices.some(device => device.type === 'local');
  return {
    engine_reachable: true,
    devices: devices.map(device => device.type === 'local'
      ? { ...device, online: null, local_capability: createEnabledLocalCapability() }
      : device),
    ...(local ? { local_devices: createEnabledLocalCapability() } : {}),
  };
}
