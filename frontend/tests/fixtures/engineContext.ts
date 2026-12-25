import { createEngineDirectoryState } from "../../src/stores/engineDirectory";
import { engineDirectory, loadEngineDirectory } from "../../src/services/engineSelection";
import { userScopeOwner, adoptUserScope } from "../../src/utils/userScope";
import { createEngineConnectionFixture } from "./engineContext.mjs";
export { createEngineConnectionFixture } from "./engineContext.mjs";

/** Browser fixtures that intercept the directory endpoint can use the production selection service. */
export function loadEngineContextFixture(owner: string) {
  adoptUserScope(owner);
  return loadEngineDirectory();
}

/** Explicit public connection fixture; metadata tests must not rely on a hidden global target. */
export async function installEngineContextFixture(owner = userScopeOwner() ?? "fixture-owner", connections = [createEngineConnectionFixture(owner)]) {
  const previous = engineDirectory.value;
  if (userScopeOwner() !== owner) adoptUserScope(owner);
  const state = createEngineDirectoryState(owner, "fixture-window", { list: async () => ({ connections }) });
  await state.load(); engineDirectory.value = state;
  return () => { if (engineDirectory.value === state) engineDirectory.value = previous; };
}
