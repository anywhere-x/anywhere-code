/**
  * Resource management service — based on file metadata plus scan discovery (no database tables).
 *
  * Skills / MCP / Rules / Subagents / product-config are split into one module per resource domain;
  * this file keeps only the re-export facade so existing import paths stay valid.
 */

export {
  RESOURCE_SOURCE_DEVICE_ID,
  globalHome,
  productResourceRoot,
  skillsDir,
  rulesDir,
  subagentsDir,
  mcpConfigPath,
  resourceStatePath,
  type ResourceState,
  readResourceState,
  setResourceEnabled,
  isResourceEnabled,
  dedupResourceItems,
  discoveredPrefix,
} from "./resource-paths";

export {
  type SkillMeta,
  type SkillItem,
  listSkills,
  uploadSkill,
  deleteSkill,
} from "./skills-service";

export {
  type McpServerConfig,
  type McpItem,
  type McpConfiguredMap,
  type PublicMcpItem,
  listMcp,
  findMcp,
  builtinBrowserMcpItem,
  resolveSessionMcp,
  resolveSessionMcpByResourceKey,
  resolveSessionMcpCandidates,
  upsertMcp,
  updateMcp,
  redactMcpItem,
  deleteMcp,
} from "./mcp-service";

export {
  type RuleItem,
  listOurRules,
  upsertRule,
  deleteRule,
  buildProductGlobalRules,
  buildGlobalRules,
  listAllRules,
  setRuleEnabled,
} from "./rules-service";

export {
  type SubagentDefinition,
  type SubagentItem,
  listSubagents,
  listSubagentsForUi,
  upsertSubagent,
  setSubagentEnabled,
  deleteSubagent,
  buildGlobalSubagents,
  ensureBuiltinSubagentsMaterialized,
} from "./subagents-service";

export {
  type EngineSkillConfig,
  type EngineMcpConfig,
  type NamedEngineSkillConfig,
  buildGlobalNamedSkills,
  buildGlobalMcps,
  createSubagentResourceResolver,
} from "./product-config";
