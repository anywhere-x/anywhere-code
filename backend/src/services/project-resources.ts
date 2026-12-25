/** Project workspace discovery reads the selected Device; product-global discovery keeps its host-owned semantics. */
import { emptyProjectResources, type ProjectResources } from "./project-resource-types";
import { readGlobalRules } from "./project-rules";
import { scanGlobalAgents } from "./project-subagents";
import { scanDeviceProjectResources } from "./device-project-resources";

export { scanDeviceProjectSkills as scanProjectSkills } from "./device-project-resources";
export { type ProjectResources } from "./project-resource-types";

/** Product-host globals are not the selected device's workspace and must not move to a remote device. */
export function scanGlobalProjectResources(): ProjectResources {
  const result = emptyProjectResources();
  readGlobalRules(result);
  scanGlobalAgents(result);
  return result;
}

/** Workspace-only discovery. Global resources have independent enabled-filtered builders and must never re-enter through this path. */
export async function scanProjectResources(
  projectPath: string | null | undefined,
  deviceId: string,
  userId: string,
): Promise<ProjectResources> {
  return scanDeviceProjectResources(projectPath, deviceId, userId);
}
