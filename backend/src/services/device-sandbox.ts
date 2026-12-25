/** Product execution always requests available process isolation. */
export function assertProductProcessSandbox(requested: unknown): void {
  if (requested === undefined || requested === true) return;
  throw Object.assign(new Error("The process sandbox is enabled by the product automatically and cannot be turned off"), { status: 400 });
}
