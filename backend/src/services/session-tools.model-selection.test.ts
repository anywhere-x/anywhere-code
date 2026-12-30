import { describe, expect, it } from "vitest";
import { resolveToolModelSelection } from "./session-tools";

/** `model:thinking_tier` is resolved the way the engine resolves a subagent's model (SA-17): the model part is a
 *  display name, the catalogue model ID, or `protocol/model`; a display name shared by several entries resolves
 *  to none of them and the refusal lists every candidate. The tier is required, must be one the entry advertises,
 *  and is never part of the identity. */
const entry = (id: string, model: string, tiers: string[], provider_type = "openai") =>
  ({ id, model, provider_type, provider_name: "provider", thinking_options: tiers.map(value => ({ value, label: value })) }) as never;

const models = [
  entry("model_glm", "GLM-5.4", ["off", "high"]),
  entry("model_kimi", "kimi-k3", []),
  entry("model_flash", "GLM-5.3-FlashX", ["low", "high"], "anthropic"),
] as never[];

describe("resolveToolModelSelection", () => {
  it("accepts the display name, the model ID and protocol/model, each with a tier", () => {
    expect(resolveToolModelSelection("GLM-5.4:high", models)).toEqual({ modelId: "model_glm", thinking: "high" });
    expect(resolveToolModelSelection("model_glm:high", models)).toEqual({ modelId: "model_glm", thinking: "high" });
    expect(resolveToolModelSelection("model_glm:off", models)).toEqual({ modelId: "model_glm", thinking: "off" });
    expect(resolveToolModelSelection("anthropic/GLM-5.3-FlashX:low", models)).toEqual({ modelId: "model_flash", thinking: "low" });
  });

  it("requires the tier: a model without one is refused, and the refusal names the model's tiers", () => {
    for (const bare of ["GLM-5.4", "model_glm", "anthropic/GLM-5.3-FlashX"]) {
      expect(() => resolveToolModelSelection(bare, models), bare).toThrow(new RegExp(`"${bare}" names no thinking tier.*GLM-5\\.3-FlashX|"${bare}" names no thinking tier.*tiers: (off, high|low, high)`));
    }
    expect(() => resolveToolModelSelection("GLM-5.4", models)).toThrow(/"GLM-5.4" names no thinking tier, and none is chosen for you\. Write GLM-5\.4 as GLM-5\.4:tier; tiers: off, high\./);
  });

  it("ignores surrounding whitespace and splits the tier on the last colon", () => {
    expect(resolveToolModelSelection("  GLM-5.4:high  ", models)).toEqual({ modelId: "model_glm", thinking: "high" });
    expect(resolveToolModelSelection("anthropic/GLM-5.3-FlashX:high", models)).toEqual({ modelId: "model_flash", thinking: "high" });
  });

  it("refuses a name that is not in the catalogue first, with or without a tier, and lists what is available", () => {
    // The model is reported before the tier: a model told to add a tier to a misspelled name would only add it.
    expect(() => resolveToolModelSelection("GLM-5.9:high", models)).toThrow(/"GLM-5.9" is not a model in list_models.*GLM-5\.4 \(model_glm\)/);
    expect(() => resolveToolModelSelection("GLM-5.9", models)).toThrow(/"GLM-5.9" is not a model in list_models/);
  });

  it("refuses a display name that several entries share, and lists every candidate", () => {
    const shared = [...models, entry("model_glm_2", "GLM-5.4", ["high"])] as never[];
    expect(() => resolveToolModelSelection("GLM-5.4", shared)).toThrow(/display name of 2 models.*GLM-5\.4 \(model_glm\), GLM-5\.4 \(model_glm_2\)/);
    expect(resolveToolModelSelection("model_glm_2:high", shared)).toEqual({ modelId: "model_glm_2", thinking: "high" });
  });

  it("refuses a tier the model does not advertise", () => {
    expect(() => resolveToolModelSelection("GLM-5.4:low", models)).toThrow(/Thinking tier "low" is not supported by GLM-5\.4\. Supported tiers: off, high\./);
  });

  it("refuses a tier a model without tiers cannot take, and refuses that model bare as well", () => {
    expect(() => resolveToolModelSelection("kimi-k3:high", models)).toThrow(/not supported by kimi-k3\. Supported tiers: none/);
    expect(() => resolveToolModelSelection("kimi-k3", models)).toThrow(/names no thinking tier.*tiers: none/);
  });

  it("refuses a colon with no tier after it, instead of treating it as part of the name", () => {
    expect(() => resolveToolModelSelection("GLM-5.4:", models)).toThrow(/"GLM-5.4:" names no thinking tier, and none is chosen for you/);
  });

  it("does not match a name case-insensitively, partially, or against another protocol", () => {
    for (const wrong of ["glm", "openai/GLM-5.3-FlashX:high", "GLM-5.4/x:high"]) {
      expect(() => resolveToolModelSelection(wrong, models), wrong).toThrow(/is not a model in list_models/);
    }
  });
});
