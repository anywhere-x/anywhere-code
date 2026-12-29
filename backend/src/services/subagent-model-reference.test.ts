import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("../db", () => ({ getDb: () => state.db }));

import {
  SubagentModelReferenceError,
  formatSubagentModelReference,
  readModelDeclaration,
  resolveSubagentModelName,
  resolveSubagentModelReference,
  splitSubagentModelReference,
  subagentModelCatalogue,
  subagentModelReferenceOf,
} from "./subagent-model-reference";

const definition = (tiers: { names: string[]; supports_off?: boolean; off_position?: number }) =>
  JSON.stringify({
    input_types: ["text/plain"],
    capabilities: { tool_calling: true },
    parameters: {},
    extra_body: {},
    extra_headers: {},
    response_header_forwarding: {},
    thinking: { ...(tiers.supports_off === false ? { supports_off: false } : {}), ...(tiers.off_position !== undefined ? { off_position: tiers.off_position } : {}), levels: tiers.names.map((name) => ({ name })) },
  });

function provider(id: string, name: string, enabled = 1): void {
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,api_key,enabled,created_at,updated_at) VALUES(?,'local-user',?,'openai','fixture',?,'now','now')")
    .run(id, name, enabled);
}
function model(id: string, providerId: string, name: string, tiers: Parameters<typeof definition>[0], owner = "local-user"): void {
  state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,definition,created_at,updated_at) VALUES(?,?,?,?,?,'now','now')")
    .run(id, owner, providerId, name, definition(tiers));
}

beforeEach(() => {
  state.db = new Database(":memory:");
  state.db.exec(SCHEMA_SQL);
  provider("p-glm", "GLM官网");
  provider("p-corp", "公司token平台");
  model("model_e6707ede-9a4", "p-glm", "GLM-5.4", { names: ["low", "high", "max"] });
  model("model_3267ac09-fc6", "p-corp", "deepseek-v4.1-flash", { names: ["low", "high", "max"] });
  model("model_f61f174f-a8c", "p-glm", "gpt-6.2-sol", { names: ["low", "medium", "high", "xhigh", "max"] });
});
afterEach(() => {
  state.db.close();
});

it("splits a reference at the last colon, so a model name may itself contain colons", () => {
  expect(splitSubagentModelReference("GLM-5.4:high")).toEqual({ name: "GLM-5.4", tier: "high" });
  expect(splitSubagentModelReference("公司token平台/GLM-5.4:high")).toEqual({ name: "公司token平台/GLM-5.4", tier: "high" });
  expect(splitSubagentModelReference("llama3:8b:high")).toEqual({ name: "llama3:8b", tier: "high" });
  // The tier is not a default: a reference without one is not a reference.
  expect(splitSubagentModelReference("GLM-5.4")).toBeNull();
  expect(splitSubagentModelReference("GLM-5.4:")).toBeNull();
  expect(splitSubagentModelReference(":high")).toBeNull();
  expect(splitSubagentModelReference("GLM-5.4:hi gh")).toBeNull();
});

it("resolves 型号:档位 to the catalogue identity the engine expects", () => {
  expect(resolveSubagentModelReference("GLM-5.4:high", "local-user")).toEqual({ model_id: "model_e6707ede-9a4", thinking: "high" });
  expect(resolveSubagentModelReference("  deepseek-v4.1-flash:max  ", "local-user")).toEqual({ model_id: "model_3267ac09-fc6", thinking: "max" });
  expect(formatSubagentModelReference("GLM-5.4", "high")).toBe("GLM-5.4:high");
});

it("lists the tiers the model picker shows, `off` at its declared position", () => {
  state.db.prepare("UPDATE models SET definition = ? WHERE id = 'model_f61f174f-a8c'").run(definition({ names: ["low", "high"], off_position: 2 }));
  const catalogue = subagentModelCatalogue("local-user");
  expect(catalogue.find((entry) => entry.id === "model_f61f174f-a8c")?.thinking).toEqual(["low", "high", "off"]);
  expect(catalogue.find((entry) => entry.id === "model_e6707ede-9a4")?.thinking).toEqual(["off", "low", "high", "max"]);
  state.db.prepare("UPDATE models SET definition = ? WHERE id = 'model_f61f174f-a8c'").run(definition({ names: ["low"], supports_off: false }));
  expect(subagentModelCatalogue("local-user").find((entry) => entry.id === "model_f61f174f-a8c")?.thinking).toEqual(["low"]);
  // A forced-thinking model has no `off`: the reference is refused, never silently rewritten to a tier the author did not write.
  expect(() => resolveSubagentModelReference("gpt-6.2-sol:off", "local-user"))
    .toThrow(/the model "gpt-6\.2-sol" has no thinking tier "off"; choose from: low$/);
  expect(resolveSubagentModelReference("gpt-6.2-sol:low", "local-user")).toEqual({ model_id: "model_f61f174f-a8c", thinking: "low" });
});

it("a reference without a tier is refused and names the spelling to use", () => {
  expect(() => resolveSubagentModelReference("GLM-5.4", "local-user")).toThrow(SubagentModelReferenceError);
  try {
    resolveSubagentModelReference("GLM-5.4", "local-user");
  } catch (error) {
    expect(error).toMatchObject({ status: 400, code: "MODEL_NOT_FOUND" });
    expect((error as Error).message).toMatch(/型号:档位/);
    // The author named a real model, so the example shows that model's own tiers.
    expect((error as Error).message).toMatch(/for example "GLM-5\.4:low" or "GLM-5\.4:high"$/);
  }
  // No real model was named, so the example comes from the catalogue.
  expect(() => resolveSubagentModelReference("GLM-9", "local-user"))
    .toThrow(/^model "GLM-9" must be written as 型号:档位, the thinking tier after the last colon, for example "[^"]+:[^"]+"$/);
});

it("an unknown model, or a tier the model does not have, is refused with what can be used instead", () => {
  expect(() => resolveSubagentModelReference("GLM-9:high", "local-user")).toThrow(/matches no enabled model .*GLM-5\.4:max/);
  expect(() => resolveSubagentModelReference("GLM-5.4:ultra", "local-user")).toThrow(/has no thinking tier "ultra"; choose from: off, low, high, max/);
  // A declared `off` is a tier like any other.
  expect(resolveSubagentModelReference("gpt-6.2-sol:off", "local-user")).toEqual({ model_id: "model_f61f174f-a8c", thinking: "off" });
});

it("a model name shared by two providers resolves to neither until the provider is written", () => {
  provider("p-other", "另一家");
  model("model_dup", "p-other", "GLM-5.4", { names: ["low", "high"] });
  expect(() => resolveSubagentModelReference("GLM-5.4:high", "local-user")).toThrow(/matches 2 models of this account; write the provider to pick one: .*/);
  try {
    resolveSubagentModelReference("GLM-5.4:high", "local-user");
  } catch (error) {
    expect((error as Error).message).toContain("GLM官网/GLM-5.4:high");
    expect((error as Error).message).toContain("另一家/GLM-5.4:high");
    // The two candidates are spelled in catalogue order, so the message is stable.
    expect((error as Error).message).toMatch(/pick one: 另一家\/GLM-5\.4:high, GLM官网\/GLM-5\.4:high$/);
  }
  expect(resolveSubagentModelReference("另一家/GLM-5.4:high", "local-user")).toEqual({ model_id: "model_dup", thinking: "high" });
  expect(resolveSubagentModelReference("GLM官网/GLM-5.4:max", "local-user")).toEqual({ model_id: "model_e6707ede-9a4", thinking: "max" });
  // A provider that does not offer the model says so and names the providers that do.
  expect(() => resolveSubagentModelReference("公司token平台/GLM-5.4:high", "local-user"))
    .toThrow(/provider "公司token平台" offers no model "GLM-5\.4" with the tier "high"; write one of: 另一家\/GLM-5\.4:high, GLM官网\/GLM-5\.4:high$/);
  // The provider offers the model, but not with that tier.
  expect(() => resolveSubagentModelReference("GLM官网/GLM-5.4:ultra", "local-user"))
    .toThrow(/the model "GLM-5\.4" has no thinking tier "ultra"; choose from: off, low, high, max$/);
});

it("models of a disabled provider, of another owner, or not in the catalogue are not resolved by name", () => {
  provider("p-off", "停用的供应商", 0);
  model("model_off", "p-off", "kimi-k3", { names: ["low"] });
  model("model_other", "p-corp", "kimi-k3", { names: ["low"] }, "someone-else");
  expect(() => resolveSubagentModelReference("kimi-k3:low", "local-user")).toThrow(/matches no enabled model/);
  expect(subagentModelCatalogue("local-user").map((entry) => entry.id)).not.toContain("model_off");
});

it("a catalogue id keeps resolving, so a definition written before the name spelling still works", () => {
  expect(resolveSubagentModelReference("model_e6707ede-9a4:high", "local-user")).toEqual({ model_id: "model_e6707ede-9a4", thinking: "high" });
  expect(() => resolveSubagentModelReference("model_e6707ede-9a4:ultra", "local-user")).toThrow(/"GLM-5\.4" has no thinking tier "ultra"/);
  expect(() => resolveSubagentModelReference("model_00000000-000:high", "local-user")).toThrow(/matches no enabled model/);
});

it("reads the two model fields as one declaration: the reference's tier wins, and an older spelling is still understood", () => {
  // The current spelling: one field, model name and tier.
  expect(readModelDeclaration("GLM-5.4:high", undefined)).toEqual({ kind: "fixed", reference: "GLM-5.4:high" });
  expect(readModelDeclaration("GLM-5.4:high", "max")).toEqual({ kind: "fixed", reference: "GLM-5.4:high" }, "the tier in the reference wins");
  // Inheriting the main agent's model.
  expect(readModelDeclaration("$inherit", "$inherit")).toEqual({ kind: "inheritModel" });
  expect(readModelDeclaration(null, null)).toEqual({ kind: "inheritModel" });
  expect(readModelDeclaration(undefined, undefined)).toEqual({ kind: "inheritModel" });
  // An older spelling: the model in `model`, the tier in the retired `thinking_level`.
  expect(readModelDeclaration("model_e6707ede-9a4", "high")).toEqual({ kind: "fixed", reference: "model_e6707ede-9a4:high" });
  expect(readModelDeclaration("GLM-5.4", "high")).toEqual({ kind: "fixed", reference: "GLM-5.4:high" });
  expect(readModelDeclaration("GLM-5.4", "$inherit")).toEqual({ kind: "inheritTier", reference: "GLM-5.4" });
  expect(readModelDeclaration("GLM-5.4", null)).toEqual({ kind: "inheritTier", reference: "GLM-5.4" });
  // A tier alone keeps the main agent's model at that tier.
  expect(readModelDeclaration(undefined, "high")).toEqual({ kind: "inheritModel", tier: "high" });
  // A model with no tier anywhere is not a choice.
  expect(readModelDeclaration("GLM-5.4", undefined)).toEqual({ kind: "missingTier", reference: "GLM-5.4" });
});

it("a tier-less reference resolves to the identity alone, for a definition that inherits the main agent's tier", () => {
  expect(resolveSubagentModelName("GLM-5.4", "local-user")).toEqual({ model_id: "model_e6707ede-9a4", thinking: "" });
  expect(resolveSubagentModelName("model_e6707ede-9a4", "local-user")).toEqual({ model_id: "model_e6707ede-9a4", thinking: "" });
  expect(() => resolveSubagentModelName("GLM-5.4:high", "local-user")).toThrow(/expects a reference without a tier/);
  expect(() => resolveSubagentModelName("no-such-model", "local-user")).toThrow(/matches no enabled model/);
});

it("the settings page writes the pick back as 型号:档位, naming the provider only when the model name is shared", () => {
  expect(subagentModelReferenceOf("model_e6707ede-9a4", "high", "local-user")).toBe("GLM-5.4:high");
  provider("p-other", "另一家");
  model("model_dup", "p-other", "GLM-5.4", { names: ["high"] });
  expect(subagentModelReferenceOf("model_e6707ede-9a4", "high", "local-user")).toBe("GLM官网/GLM-5.4:high");
  expect(subagentModelReferenceOf("model_3267ac09-fc6", "max", "local-user")).toBe("deepseek-v4.1-flash:max");
  // A round trip: what the page writes reads back as the same catalogue identity.
  const written = subagentModelReferenceOf("model_e6707ede-9a4", "high", "local-user");
  expect(resolveSubagentModelReference(written, "local-user")).toEqual({ model_id: "model_e6707ede-9a4", thinking: "high" });
  expect(() => subagentModelReferenceOf("model_00000000-000", "high", "local-user")).toThrow(/not in this account's enabled catalogue/);
});

it("a model that offers no thinking tiers has the one tier every session sends for it", () => {
  state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,definition,created_at,updated_at) VALUES('model_plain','local-user','p-glm','plain-model','{}','now','now')").run();
  expect(subagentModelCatalogue("local-user").find((entry) => entry.id === "model_plain")?.thinking).toEqual(["off"]);
  expect(resolveSubagentModelReference("plain-model:off", "local-user")).toEqual({ model_id: "model_plain", thinking: "off" });
  expect(() => resolveSubagentModelReference("plain-model:high", "local-user")).toThrow(/has no thinking tier "high"; choose from: off/);
});
