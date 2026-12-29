/**
  * Product self-managed Subagents service — Markdown definitions plus source adapters and built-in materialization.
 *
  * Enabled state all lives in resource-state.json. Chat delivers an EngineSubagentDefinition via
  * buildGlobalSubagents() and no longer queries an engine catalogue.
 */

import fs from "fs";
import path from "path";
import { createHash, randomUUID } from "crypto";
import { getDb } from "../db";
import { normalizeSubagentPermission } from "./subagents/permission";
import { materializeBuiltinResources } from "./builtin-materialization";

import {
  globalHome,
  subagentsDir,
  builtinSubagentsDir,
  packagedBuiltinSubagentsDir,
  isResourceEnabled,
  setResourceEnabled,
  dedupResourceItems,
  discoveredPrefix,
  discoveredResourceDefault,
} from "./resource-paths";
import {
  parseSubagentMarkdown,
  serializeAnywhereSubagent,
  toEnginePayload,
  normalizeSubagentLimits,
} from "./subagents/adapters";
import { createSubagentResourceResolver } from "./product-config";
import type { SubagentModelFields } from "../../../contracts/subagent-model";
import {
  readSubagentModelPreferences, resolveSubagentModel, normalizeSubagentModelPreference, writeSubagentModelPreference,
  type SubagentModelPreference,
} from "./subagent-models";
import { normalizeSubagentMcpSelection, readSubagentMcpSelections, writeSubagentMcpSelection, type SubagentMcpFields, type SubagentMcpSelection } from "./subagent-mcps";
import { definitionModelMode } from "./subagents/contracts";
import { readModelDeclaration, resolveSubagentModelReference, subagentModelReferenceOf } from "./subagent-model-reference";
import type {
  EngineSubagentDefinition,
  EngineSubagentPayload,
  ParseSubagentResult,
  SubagentSourceDiagnostic,
  SubagentSourceKind,
} from "./subagents/contracts";

export type SubagentDefinition = EngineSubagentDefinition;

export interface SubagentItem {
  name: string;
  state_key: string;
  description: string;
  system_prompt: string;
  source: "local" | "discovered" | "builtin";
  discovered_from: string | null;
  enabled: boolean;
  editable: boolean;
  definition: EngineSubagentDefinition;
  label?: string;
  permission_policy?: "inherit" | "custom";
  diagnostics?: SubagentSourceDiagnostic[];
}

interface DiscoveredSubagentPath {
  dir: string;
  label: string;
  sourceKind: SubagentSourceKind;
}

const DISCOVERED_SUBAGENT_PATHS: DiscoveredSubagentPath[] = [
    { dir: path.join(globalHome(), ".agents", "agents"), label: "Agents convention", sourceKind: "anywhere" },
  { dir: path.join(globalHome(), ".cursor", "agents"), label: "Cursor", sourceKind: "cursor" },
  { dir: path.join(globalHome(), ".claude", "agents"), label: "Claude Code", sourceKind: "claude" },
];

function toItem(
  parsed: ParseSubagentResult,
  source: SubagentItem["source"],
  discoveredFrom: string | null,
): SubagentItem | null {
  if (!parsed.definition) return null;
  const definition = parsed.definition;
  return {
    name: definition.name,
    state_key: "",
    description: definition.description,
    system_prompt: definition.system_prompt,
    source,
    discovered_from: discoveredFrom,
    enabled: true,
    editable: source === "local",
    definition,
    label: definition.label || definition.name,
    permission_policy: definition.permission ? "custom" : "inherit",
    ...(parsed.diagnostics.length ? { diagnostics: parsed.diagnostics } : {}),
  };
}

function scanMarkdownDir(
  dir: string,
  sourceKind: SubagentSourceKind,
  source: SubagentItem["source"],
  discoveredFrom: string | null,
): SubagentItem[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const items: SubagentItem[] = [];
  for (const fname of entries.sort()) {
    if (!fname.endsWith(".md")) continue;
    const fpath = path.join(dir, fname);
    try {
      if (!fs.statSync(fpath).isFile()) continue;
      const raw = fs.readFileSync(fpath, "utf-8");
      const parsed = parseSubagentMarkdown({
        raw,
        sourceKind,
        sourcePath: fpath,
        fallbackName: fname.slice(0, -3),
      });
      const item = toItem(parsed, source, discoveredFrom);
      if (item) items.push(item);
      else if (parsed.diagnostics.length) {
        const codes = parsed.diagnostics.map((d) => d.message).join("；");
        console.warn(`[subagents] skipping invalid definition ${fpath}: ${codes}`);
      }
    } catch {
      /* skip unreadable files */
    }
  }
  return items;
}

export function ensureBuiltinSubagentsMaterialized(): { synced: string[]; pruned: string[] } {
  const seedRoot = packagedBuiltinSubagentsDir();
  const destRoot = builtinSubagentsDir();

  if (!fs.existsSync(seedRoot)) {
    console.warn(`[builtin-subagents] the in-package seed directory does not exist: ${seedRoot}`);
    return { synced: [], pruned: [] };
  }

  const result = materializeBuiltinResources(seedRoot, destRoot, (name, stat) => (
    name.endsWith(".md") && stat.isFile()
  ));
  return {
    synced: result.synced.map((name) => name.slice(0, -3)),
    pruned: result.pruned.map((name) => name.endsWith(".md") ? name.slice(0, -3) : name),
  };
}

/**
  * List every subagent (product self-managed + built-in + discovered).
  * Dedupe priority: local > builtin > discovered.
 */
export function listSubagents(): SubagentItem[] {
  const ours = scanMarkdownDir(subagentsDir(), "anywhere", "local", null).map((s) => {
    const stateKey = `product/${s.name}`;
    return { ...s, state_key: stateKey, enabled: isResourceEnabled("subagents", stateKey) };
  });
  const builtins = scanMarkdownDir(
    builtinSubagentsDir(),
    "anywhere",
    "builtin",
    null,
  ).map((s) => ({
    ...s,
    state_key: `builtin/${s.name}`,
    enabled: true,
    editable: false,
  }));
  const discovered: SubagentItem[] = [];
  for (const { dir, label, sourceKind } of DISCOVERED_SUBAGENT_PATHS) {
    const prefix = discoveredPrefix(label);
    const items = scanMarkdownDir(dir, sourceKind, "discovered", label).map((s) => {
      const stateKey = `${prefix}/${s.name}`;
      return { ...s, state_key: stateKey, enabled: isResourceEnabled("subagents", stateKey, discoveredResourceDefault(dir)) };
    });
    discovered.push(...items);
  }
  return dedupResourceItems([...ours, ...builtins, ...discovered]);
}

/** Only safe model metadata crosses the UI boundary; arbitrary parameter buckets may contain secrets. */
function subagentUiItem(item: SubagentItem): SubagentItem {
  const definition = { ...item.definition };
  if (item.diagnostics?.some((diagnostic) => diagnostic.field === "permission" && diagnostic.code === "invalid_field")) delete definition.permission;
  const model = definition.model_config;
  if (model) {
    const safe: Record<string, unknown> = {};
    for (const key of ["id", "provider", "model", "api_format", "thinking_level"]) {
      if (typeof model[key] === "string") safe[key] = model[key];
    }
    if (typeof model.context_size === "number") safe.context_size = model.context_size;
    if (model.api_format === "responses" && typeof model.supports_custom_tools === "boolean") safe.supports_custom_tools = model.supports_custom_tools;
    if (Array.isArray(model.input_types) && model.input_types.every((value) => typeof value === "string")) safe.input_types = [...model.input_types];
    definition.model_config = safe;
  }
  return { ...item, definition };
}

type SubagentUiItem = SubagentItem & SubagentModelFields & SubagentMcpFields;

function subagentUiModel(definition: EngineSubagentDefinition, preference?: SubagentModelPreference): SubagentModelFields {
  const hasMarkdownModel = Object.hasOwn(definition, "model") || Object.hasOwn(definition, "thinking_level") || Object.hasOwn(definition, "model_config");
  const mode = hasMarkdownModel ? definitionModelMode(definition) : preference?.mode ?? definitionModelMode(definition);
  return {
    model_mode: mode,
    model_selection: hasMarkdownModel ? null : preference?.selection ?? null,
    model_source: mode === "fixed" ? (hasMarkdownModel || !preference ? "definition" : "selection") : "inherit",
  };
}

export function listSubagentsForUi(owner?: string): SubagentUiItem[] {
  const preferences = owner ? readSubagentModelPreferences(owner) : undefined;
  const mcpSelections = owner ? readSubagentMcpSelections(owner) : undefined;
  return listSubagents().map((item) => ({
    ...subagentUiItem(item),
    ...subagentUiModel(item.definition, preferences?.get(item.state_key)),
    ...subagentUiMcps(item.definition, mcpSelections?.get(item.state_key)),
  }));
}

/**
  * The per-definition MCP service selection (TL-38), projected onto the UI item.
  * Markdown is authoritative; a legacy account selection is only a compatibility fallback.
  */
function subagentUiMcps(definition: EngineSubagentDefinition, selection: SubagentMcpSelection | undefined): SubagentMcpFields {
  // Markdown is authoritative. The settings row is only a compatibility fallback for definitions
  // written before `mcps` became a Markdown field.
  const effective = Object.prototype.hasOwnProperty.call(definition, "mcps") ? definition.mcps : selection?.services;
  return { mcp_mode: effective ? "selected" : "inherit", mcp_services: effective ? [...effective] : [] };
}

function mergeDefinitionModel(previous: Record<string, unknown> | undefined, incoming: Record<string, unknown>): Record<string, unknown> {
  const sameProvider = (!Object.hasOwn(incoming, "provider") || incoming.provider === previous?.provider)
    && (!Object.hasOwn(incoming, "base_url") || incoming.base_url === previous?.base_url);
  const next = sameProvider ? { ...previous, ...incoming } : { ...incoming };
  if (typeof next.api_key !== "string" || !next.api_key.trim()) {
    throw Object.assign(new Error("The subagent model has no API key; changing the provider or base URL requires a new key, or use the user model selection"), { status: 400 });
  }
  return next;
}

/**
  * A saved definition must name a model the owner's catalogue can resolve, with a tier the model has — so a
  * misspelt name or tier is refused here, in the editor, instead of failing the first dispatch. The definition
  * is stored exactly as written; only the check is by catalogue. An older spelling that inherits the main agent's
  * tier cannot be checked now (the tier is not known yet) and is left to request assembly, as it always was.
  */
function assertResolvableModelDeclaration(definition: EngineSubagentDefinition, owner: string): void {
  const declaration = readModelDeclaration(definition.model, definition.thinking_level);
  if (declaration.kind === "fixed") resolveSubagentModelReference(declaration.reference, owner);
  else if (declaration.kind === "missingTier") {
    throw Object.assign(new Error(`model "${declaration.reference}" must be written as 型号:档位; there is no default thinking tier`), {
      status: 400, code: "INVALID_ARGUMENT", retryable: false,
    });
  }
}

export function upsertSubagent(input: {
  name?: string;
  description?: string;
  system_prompt?: string;
  label?: string | null;
  tools?: string[] | null;
  /** MCP service names (TL-38). null restores inheritance; [] selects no service. */
  mcps?: string[] | null;
  permission?: EngineSubagentDefinition["permission"] | null;
  model_mode?: unknown;
  model_selection?: unknown;
  avatar?: unknown;
  model_config?: Record<string, unknown>;
  model?: string | null;
  thinking_level?: string | null;
  limit_config?: EngineSubagentDefinition["limit_config"];
  skills?: string[] | null;
  subagents?: unknown;
}, owner?: string): SubagentUiItem {
  if (Object.prototype.hasOwnProperty.call(input, "subagents")) {
    throw Object.assign(new Error("A subagent cannot nest subagents"), { status: 400 });
  }
  for (const key of ["context_config", "hooks"]) {
    if (Object.prototype.hasOwnProperty.call(input, key)) throw Object.assign(new Error(`The current engine does not support subagent field ${key}`), { status: 400 });
  }
  if (Object.prototype.hasOwnProperty.call(input, "disabled_tools")) {
    throw Object.assign(new Error("disabled_tools has been removed; exclude built-in tools through tools (a pure \"!Tool\" array)"), { status: 400 });
  }
  const name = String(input.name || "").trim();
  if (!name) {
    throw Object.assign(new Error("Subagent name is required"), { status: 400 });
  }
  if (name === "forkAgent") {
    throw Object.assign(new Error("forkAgent is an engine run mode and cannot be a product definition"), { status: 400 });
  }
  if (!input.system_prompt || !input.system_prompt.trim()) {
    throw Object.assign(new Error("Subagent system_prompt is required"), { status: 400 });
  }
  if (!String(input.description || "").trim()) {
    throw Object.assign(new Error("Subagent description is required"), { status: 400 });
  }
  const safeName = name.replace(/[^A-Za-z0-9._-]/g, "_");
  const label = String(input.label || "").trim();
  const existing = listSubagents().find((item) => item.name === safeName && item.source === "local");
  const definition: EngineSubagentDefinition = {
    ...existing?.definition,
    name: safeName,
    description: String(input.description).trim(),
    system_prompt: input.system_prompt.trim(),
    ...(label ? { label } : {}),
  };
  if (Object.prototype.hasOwnProperty.call(input, "label") && !label) delete definition.label;
  for (const key of ["tools", "skills"] as const) {
    // Upsert receives a complete definition. Omitting skills means restoring inheritance
    // from the current catalog, so remove an older explicit whitelist/empty list.
    if (key === "skills" && (!Object.prototype.hasOwnProperty.call(input, key) || input[key] === undefined)) {
      delete definition.skills;
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(input, key) || input[key] === undefined) continue;
    const value = input[key];
    if (value === null || key === "tools" && Array.isArray(value) && value.length === 0) {
      if (key === "tools") delete definition.tools;
      else definition.skills = [];
      continue;
    }
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim())) {
      throw Object.assign(new Error(`${key} must be an array of names; for tools null/[] means inherit, for skills null/[] means no skills`), { status: 400 });
    }
    definition[key] = [...new Set(value.map((item) => item.trim()))];
  }
  if (Object.prototype.hasOwnProperty.call(input, "permission") && input.permission !== undefined) {
    if (input.permission === null) delete definition.permission;
    else if (typeof input.permission === "object" && !Array.isArray(input.permission)) definition.permission = normalizeSubagentPermission(input.permission);
    else throw Object.assign(new Error("permission must be an object; pass null to inherit"), { status: 400 });
  }
  if (Object.hasOwn(definition, "permission")) definition.permission = normalizeSubagentPermission(definition.permission);
  if (Object.prototype.hasOwnProperty.call(input, "model") || Object.prototype.hasOwnProperty.call(input, "thinking_level")) {
    // The Markdown `model` reference is `型号:档位` (or an explicit `$inherit`/`null`). A reference that names a
    // catalogue model is checked against the owner's catalogue here, so a misspelt name or tier is refused at save
    // time instead of failing the first dispatch; it is stored as written.
    if (input.model !== undefined) {
      if (input.model === null) definition.model = null;
      else if (typeof input.model === "string" && input.model.trim()) definition.model = input.model.trim();
      else throw Object.assign(new Error("model must be a non-empty string or null"), { status: 400, code: "INVALID_ARGUMENT" });
    }
    // `thinking_level` is retired in favour of the tier in the `model` reference. It is still accepted so an older
    // client's save is not refused; it only has an effect while the reference carries no tier of its own.
    if (input.thinking_level !== undefined) {
      if (input.thinking_level === null) definition.thinking_level = null;
      else if (typeof input.thinking_level === "string" && input.thinking_level.trim()) definition.thinking_level = input.thinking_level.trim();
      else throw Object.assign(new Error("thinking_level must be a non-empty string or null"), { status: 400, code: "INVALID_ARGUMENT" });
    }
    delete definition.model_config;
    // A definition that fixes a catalogue model is checked against the owner's catalogue here, so a misspelt name
    // or tier is refused at save time instead of failing the first dispatch. It is stored as written.
    if (owner) assertResolvableModelDeclaration(definition, owner);
  }
  if (input.model_config) definition.model_config = mergeDefinitionModel(definition.model_config, input.model_config);
  if (Object.prototype.hasOwnProperty.call(input, "limit_config") && input.limit_config !== undefined) {
    definition.limit_config = normalizeSubagentLimits(input.limit_config);
  }

  if (Object.hasOwn(definition, "limit_config")) definition.limit_config = normalizeSubagentLimits(definition.limit_config);

  const hasModel = input.model_mode !== undefined || input.model_selection !== undefined;
  if (hasModel) {
    if (!owner) throw Object.assign(new Error("Model selection is missing the user identity"), { status: 400 });
    const useDefinition = input.model_mode === "fixed" && input.model_selection === undefined && definitionModelMode(definition) === "fixed";
    if (!useDefinition) {
      const preference = normalizeSubagentModelPreference(input.model_mode, input.model_selection, owner);
      if (preference.mode === "fixed") {
        // The settings page picks by catalogue identity; the file records the name and tier a person can read.
        definition.model = subagentModelReferenceOf(preference.selection.model_id, preference.selection.thinking, owner);
        delete definition.thinking_level;
      } else if (preference.mode === "inheritFixed") {
        definition.model = null;
        definition.thinking_level = null;
      } else {
        delete definition.model;
        delete definition.thinking_level;
      }
      delete definition.model_config;
    }
  }
  // `mcps` is part of the Markdown definition. Omission means inherit and removes the
  // old settings-row override so the file remains the only authoritative definition.
  if (Object.prototype.hasOwnProperty.call(input, "mcps") && input.mcps !== undefined && input.mcps !== null) {
    definition.mcps = normalizeSubagentMcpSelection(input.mcps).services;
  } else {
    delete definition.mcps;
  }
  const dir = subagentsDir();
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${safeName}.md`);
  const temporary = path.join(dir, `.${safeName}.${randomUUID()}.tmp`);
  const previous = fs.existsSync(target) ? fs.readFileSync(target) : null;
  let installed = false;
  if (previous && existing?.diagnostics?.some((diagnostic) => diagnostic.field === "limit_config") && Object.hasOwn(input, "limit_config")) {
    const history = path.join(dir, ".history"); fs.mkdirSync(history, { recursive: true, mode: 0o700 });
    const backup = path.join(history, `${safeName}.${createHash("sha256").update(previous).digest("hex")}.backup`);
    if (fs.existsSync(backup)) {
      if (!fs.readFileSync(backup).equals(previous)) throw new Error("The subagent history backup is incomplete; the original file is unchanged");
    } else {
      const partial = `${backup}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(partial, previous, { flag: "wx", mode: 0o600 });
        fs.linkSync(partial, backup);
      } finally { if (fs.existsSync(partial)) fs.unlinkSync(partial); }
    }
  }
  try {
    fs.writeFileSync(temporary, serializeAnywhereSubagent(definition), { mode: 0o600 });
    const install = () => {
      // Remove the pre-Markdown overrides whenever this definition is saved.
      // The serialized file is now the source of truth.
      if (owner) {
        writeSubagentModelPreference(`product/${safeName}`, null, owner);
        writeSubagentMcpSelection(`product/${safeName}`, null, owner);
      }
      fs.renameSync(temporary, target);
      installed = true;
    };
    if (hasModel || owner) getDb().transaction(install)();
    else install();
  } catch (err) {
    if (installed) {
      if (previous) {
        fs.writeFileSync(temporary, previous, { mode: 0o600 });
        fs.renameSync(temporary, target);
      } else fs.rmSync(target);
    }
    throw err;
  } finally {
    if (fs.existsSync(temporary)) fs.rmSync(temporary);
  }
  const stateKey = `product/${safeName}`;
  if (owner) return listSubagentsForUi(owner).find((item) => item.state_key === stateKey)!;
  return {
    ...subagentUiItem({
      name: safeName,
      state_key: stateKey,
      description: definition.description,
      system_prompt: definition.system_prompt,
      source: "local",
      discovered_from: null,
      enabled: isResourceEnabled("subagents", stateKey),
      editable: true,
      definition,
      label: definition.label || definition.name,
      permission_policy: definition.permission ? "custom" : "inherit",
    }),
    ...subagentUiModel(definition),
    ...subagentUiMcps(definition, undefined),
  };
}

export function setSubagentEnabled(stateKey: string, enabled: boolean): void {
  if (!listSubagents().some((item) => item.state_key === stateKey)) {
    throw Object.assign(new Error(`Unknown subagent state_key: ${stateKey}`), { status: 404 });
  }
  setResourceEnabled("subagents", stateKey, enabled);
}

export function deleteSubagent(name: string): void {
  const sub = listSubagents().find((item) => item.name === name);
  if (!sub) {
    throw Object.assign(new Error(`Subagent ${name} does not exist`), { status: 404 });
  }
  if (sub.source !== "local") {
    throw Object.assign(new Error(`Subagent ${name} is not self-managed and cannot be deleted`), { status: 403 });
  }
  const safeName = String(sub.name || "").replace(/[^A-Za-z0-9._-]/g, "_");
  fs.rmSync(path.join(subagentsDir(), `${safeName}.md`), { force: true });
}

export function buildGlobalSubagents(
  resolver = createSubagentResourceResolver(),
  owner?: string,
): EngineSubagentPayload[] {
  const preferences = owner ? readSubagentModelPreferences(owner) : undefined;
  const mcpSelections = owner ? readSubagentMcpSelections(owner) : undefined;
  const seen = new Set<string>();
  const result: EngineSubagentPayload[] = [];
  for (const s of listSubagents()) {
    if (s.enabled === false) continue;
    if (seen.has(s.name)) continue;
    seen.add(s.name);
    const payload = toEnginePayload(s.definition, resolver);
    const preference = preferences?.get(s.state_key);
    const hasMarkdownModel = Object.hasOwn(s.definition, "model") || Object.hasOwn(s.definition, "thinking_level") || Object.hasOwn(s.definition, "model_config");
    if (preference && !hasMarkdownModel) {
      payload.model_selection = preference.mode;
      delete payload.model;
      delete payload.thinking_level;
      if (preference.mode === "fixed") payload.model_config = resolveSubagentModel(preference.selection, owner!);
      else delete payload.model_config;
    }
    // TL-38: Markdown is authoritative. Keep the old account selection only for definitions
    // created before the field was accepted in Markdown.
    const mcpSelection = mcpSelections?.get(s.state_key);
    if (!Object.prototype.hasOwnProperty.call(payload, "mcps") && mcpSelection) payload.mcps = [...mcpSelection.services];
    result.push(payload);
  }
  return result;
}
