/** Every enabled device in this product is available to the Agent. */
export function assertProductDeviceAccess(requested: unknown): void {
  if (requested === undefined || requested === true) return;
  throw Object.assign(new Error("Devices in this product are always available to agents"), { status: 400 });
}
