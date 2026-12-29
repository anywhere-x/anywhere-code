/**
  * The subagent Markdown `model` reference: `型号:档位` (e.g. `GLM-5.4:high`).
  *
  * A Markdown definition is written and read by people, so it names a model the way the model picker and the
  * engine's environment notice do — by its model name and thinking tier — never by the catalogue's random
  * `model_xxxxxxxx` id, which is invisible everywhere a person looks. The reference is resolved against the
  * owner's catalogue at the moment the definition is used or saved; only the resolved identity travels further
  * (CF-23: the product model identity `model.id` is passed through untouched).
  *
  * The tier is mandatory: a definition fixes the model it runs with, and "which tier" is part of that choice.
  * The separator is the LAST colon, because a model name may itself contain colons (`llama3:8b`) while a tier
  * name never does (it is spelled as `id:level` on the engine wire, SA-17).
  *
  * A model name shared by several catalogue entries of the same owner resolves to none of them; the reference must
  * then be written `供应商/型号:档位`. A catalogue id is still accepted, so a definition written before this
  * spelling keeps working.
  */

import { getDb } from "../db";
import { modelSelectionMetadata } from "./model-config";
import type { SubagentModelSelection } from "../../../contracts/subagent-model";

/** A reference that resolved to no catalogue entry. The message names what was given and what can be used instead. */
export class SubagentModelReferenceError extends Error {
  readonly status = 400;
  readonly code = "MODEL_NOT_FOUND";
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = "SubagentModelReferenceError";
  }
}

interface CatalogueEntry {
  id: string;
  model: string;
  provider_name: string | null;
  thinking: string[];
}

/** What a definition's two model fields declare, after reading them together. */
export type ModelDeclaration =
  /** `型号:档位`: the definition fixes both the model and its thinking tier. */
  | { kind: "fixed"; reference: string }
  /** The model is named and its tier is explicitly inherited from the main agent (an older spelling). */
  | { kind: "inheritTier"; reference: string }
  /** No model of its own: the definition inherits the main agent's model (and tier, unless `tier` says otherwise). */
  | { kind: "inheritModel"; tier?: string }
  /** A model is named but no tier is given anywhere. There is no default tier, so this is refused. */
  | { kind: "missingTier"; reference: string };

/**
  * Read a definition's two model fields as one declaration.
  *
  * The tier inside the `model` reference wins. A definition written before that spelling existed put the model
  * (a catalogue id) in `model` and its tier in the now-retired `thinking_level`: a concrete tier there is joined
  * onto the reference; an explicit `$inherit`/`null` there inherits the main agent's tier. A model named with no
  * tier anywhere is `missingTier` — it is never read as "use some default tier". A tier alone (no model) keeps the
  * main agent's model at that tier, as the retired field always meant.
  */
export function readModelDeclaration(model: unknown, thinkingLevel: unknown): ModelDeclaration {
  const reference = typeof model === "string" ? model.trim() : "";
  const tier = typeof thinkingLevel === "string" ? thinkingLevel.trim() : "";
  const modelInherited = model === null || model === undefined || reference === "$inherit" || reference === "";
  const tierInherited = thinkingLevel === null || thinkingLevel === undefined || tier === "$inherit" || tier === "";
  if (modelInherited) return tierInherited ? { kind: "inheritModel" } : { kind: "inheritModel", tier };
  if (splitSubagentModelReference(reference)) return { kind: "fixed", reference };
  if (!tierInherited) return { kind: "fixed", reference: formatSubagentModelReference(reference, tier) };
  if (thinkingLevel === null || tier === "$inherit") return { kind: "inheritTier", reference };
  return { kind: "missingTier", reference };
}

/** Reference → its two halves. `null` when it is not `name:tier` at all (no tier, or an empty half). */
export function splitSubagentModelReference(reference: string): { name: string; tier: string } | null {
  const text = reference.trim();
  const separator = text.lastIndexOf(":");
  // A `provider/name` prefix carries no colon of its own, so the last colon always separates the tier.
  if (separator <= 0 || separator === text.length - 1) return null;
  const tier = text.slice(separator + 1);
  if (/\s/.test(tier)) return null;
  return { name: text.slice(0, separator), tier };
}

/** The Markdown spelling of a catalogue pick: `型号:档位`. */
export function formatSubagentModelReference(name: string, tier: string): string {
  return `${name}:${tier}`;
}

/** The owner's catalogue: every model whose provider is enabled, newest first (the picker's order). */
export function subagentModelCatalogue(owner: string): CatalogueEntry[] {
  const rows = getDb().prepare(
    `SELECT m.id, m.model, m.definition, m.api_format, p.name AS provider_name
     FROM models m JOIN providers p ON p.id = m.provider_id AND p.owner_user_id = m.owner_user_id
     WHERE m.owner_user_id = ? AND p.enabled = 1
     ORDER BY m.created_at DESC, m.id`,
  ).all(owner) as Array<Omit<CatalogueEntry, "thinking"> & { definition: string; api_format: string }>;
  return rows.map(({ definition, api_format, ...row }): CatalogueEntry => {
    const tiers = modelSelectionMetadata({ ...row, definition, api_format }).thinking_options.map((option) => option.value);
    return {
      ...row,
      // The tier list the model picker shows, so a reference can be copied straight from it. A model that offers no
      // thinking tiers still has the one tier every session sends for it, `off`.
      thinking: tiers.length ? tiers : ["off"],
    };
  });
}

/**
  * The Markdown spelling of a catalogue pick the settings page made by identity: `型号:档位`.
  *
  * When the owner's catalogue holds another enabled model with the same model name, the provider is written too
  * (`供应商/型号:档位`), so that the file reads back to the very entry that was picked.
  */
export function subagentModelReferenceOf(modelId: string, tier: string, owner: string): string {
  const catalogue = subagentModelCatalogue(owner);
  const entry = catalogue.find((candidate) => candidate.id === modelId);
  if (!entry) {
    throw new SubagentModelReferenceError(
      `the model with id "${modelId}" is not in this account's enabled catalogue; pick a model again`,
    );
  }
  const shared = catalogue.filter((candidate) => candidate.model === entry.model).length > 1;
  const name = shared ? `${entry.provider_name}/${entry.model}` : entry.model;
  return formatSubagentModelReference(name, tier);
}

function usableReferences(catalogue: readonly CatalogueEntry[]): string {
  return catalogue
    .flatMap((entry) => entry.thinking.map((tier) => formatSubagentModelReference(entry.model, tier)))
    .sort()
    .join(", ");
}

/**
  * Resolve a Markdown `model` reference against the owner's catalogue to the identity the engine expects.
  *
  * The reference always carries a tier; a tier-less reference is refused (there is no default tier).
  * Accepted spellings of one entry: `型号:档位`, `供应商/型号:档位` (required when the model name is shared), and
  * `model_xxxxxxxx:档位` (the catalogue id, kept for definitions written before the name spelling existed).
  * Every other input is refused with a reason that tells the author what to write instead.
  */
export function resolveSubagentModelReference(reference: string, owner: string): SubagentModelSelection {
  const text = reference.trim();
  const catalogue = subagentModelCatalogue(owner);
  const parts = splitSubagentModelReference(text);
  if (!text || !parts) {
    // When the author already named a real model, show that model's own tiers rather than a generic example.
    const named = text ? catalogue.find((entry) => entry.model === text || entry.id === text) : undefined;
    const shown = named
      ? named.thinking.filter((tier) => tier !== "off").slice(0, 2).map((tier) => `"${formatSubagentModelReference(named.model, tier)}"`).join(" or ")
      : example(catalogue);
    throw new SubagentModelReferenceError(
      `model "${text}" must be written as 型号:档位, the thinking tier after the last colon, for example ${shown}`,
    );
  }
  const { name, tier } = parts;
  const byId = catalogue.find((entry) => entry.id === name);
  if (byId) {
    if (!byId.thinking.includes(tier)) {
      throw new SubagentModelReferenceError(
        `model "${text}": the model named "${byId.model}" has no thinking tier "${tier}"; choose from: ${byId.thinking.join(", ") || "none"}`,
      );
    }
    return { model_id: byId.id, thinking: tier };
  }

  // `供应商/型号` names the provider when the model name alone is shared. A `provider/name` reference carries
  // no colon of its own, so everything before the last colon is the model half.
  const slash = name.indexOf("/");
  const providerPrefix = slash > 0 ? name.slice(0, slash) : null;
  const modelName = slash > 0 ? name.slice(slash + 1) : name;
  const sameName = catalogue.filter((entry) => entry.model === modelName);
  const candidates = providerPrefix === null ? sameName : sameName.filter((entry) => entry.provider_name === providerPrefix);
  const spellingsOf = (entries: CatalogueEntry[]) =>
    entries.map((entry) => formatSubagentModelReference(`${entry.provider_name}/${entry.model}`, tier)).join(", ");

  if (candidates.length === 1) {
    const [entry] = candidates;
    if (entry.thinking.includes(tier)) return { model_id: entry.id, thinking: tier };
    throw new SubagentModelReferenceError(
      `model "${text}": the model "${entry.model}" has no thinking tier "${tier}"; choose from: ${entry.thinking.join(", ") || "none"}`,
    );
  }
  // Every refusal below names what can be written instead, and each input reaches exactly one of them.
  if (candidates.length > 1) {
    throw new SubagentModelReferenceError(
      `model "${text}" matches ${candidates.length} models of this account; write the provider to pick one: ${spellingsOf(candidates)}`,
    );
  }
  if (providerPrefix !== null && sameName.length) {
    throw new SubagentModelReferenceError(
      `model "${text}": provider "${providerPrefix}" offers no model "${modelName}" with the tier "${tier}"; write one of: ${spellingsOf(sameName)}`,
    );
  }
  if (sameName.length) {
    const tiers = [...new Set(sameName.flatMap((entry) => entry.thinking))];
    throw new SubagentModelReferenceError(
      `model "${text}": the model "${modelName}" has no thinking tier "${tier}"; choose from: ${tiers.join(", ") || "none"}`,
    );
  }
  throw new SubagentModelReferenceError(
    `model "${text}" matches no enabled model of this account; choose from: ${usableReferences(catalogue) || "none"}`,
  );
}

/**
  * Resolve a reference that names a model but carries no tier to its catalogue identity alone (`thinking: ""`).
  *
  * This is the one legal tier-less case: a definition written before the tier moved into the reference declared the
  * model in `model` and inherited the tier from the main agent in `thinking_level`. The caller supplies the
  * parent's effective tier. It is never used to validate a save — a saved reference must carry its tier.
  */
export function resolveSubagentModelName(reference: string, owner: string): SubagentModelSelection {
  const name = reference.trim();
  if (splitSubagentModelReference(name)) {
    throw new Error("resolveSubagentModelName expects a reference without a tier; use resolveSubagentModelReference");
  }
  const catalogue = subagentModelCatalogue(owner);
  const byId = catalogue.find((entry) => entry.id === name);
  if (byId) return { model_id: byId.id, thinking: "" };
  const slash = name.indexOf("/");
  const providerPrefix = slash > 0 ? name.slice(0, slash) : null;
  const modelName = slash > 0 ? name.slice(slash + 1) : name;
  const sameName = catalogue.filter((entry) => entry.model === modelName);
  const candidates = providerPrefix === null ? sameName : sameName.filter((entry) => entry.provider_name === providerPrefix);
  if (candidates.length === 1) return { model_id: candidates[0].id, thinking: "" };
  if (candidates.length > 1) {
    throw new SubagentModelReferenceError(
      `model "${name}" matches ${candidates.length} models of this account; write the provider to pick one: ${candidates.map((entry) => `${entry.provider_name}/${entry.model}`).join(", ")}`,
    );
  }
  if (providerPrefix !== null && sameName.length) {
    throw new SubagentModelReferenceError(
      `model "${name}": provider "${providerPrefix}" offers no model "${modelName}"; write one of: ${sameName.map((entry) => `${entry.provider_name}/${entry.model}`).join(", ")}`,
    );
  }
  throw new SubagentModelReferenceError(
    `model "${name}" matches no enabled model of this account; choose from: ${catalogue.map((entry) => entry.model).filter((value, index, all) => all.indexOf(value) === index).join(", ") || "none"}`,
  );
}

function example(catalogue: readonly CatalogueEntry[]): string {
  const entry = catalogue[0];
  // A thinking tier, not `off`: the example should show what a tier looks like.
  const tier = entry?.thinking.find((name) => name !== "off") ?? entry?.thinking[0];
  return entry && tier ? `"${formatSubagentModelReference(entry.model, tier)}"` : "the model name and thinking tier shown in the model picker";
}
