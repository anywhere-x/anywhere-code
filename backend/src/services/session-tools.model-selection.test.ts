import { describe, expect, it } from "vitest";
import { resolveToolModelSelection } from "./session-tools";

/** `model[:thinking_tier]` is resolved the way the engine resolves a subagent's model (SA-17): the model part
 *  is a display name, the catalogue model ID, or `protocol/model`; a display name shared by several entries
 *  resolves to none of them and the refusal lists every candidate; the tier is never part of the identity. */
const entry = (id: string, model: string, tiers: string[], provider_type = "openai") =>
  ({ id, model, provider_type, provider_name: "provider", thinking_options: tiers.map(value => ({ value, label: value })) }) as never;

const models = [
  entry("model_glm", "GLM-5.4", ["off", "high"]),
  entry("model_kimi", "kimi-k3", []),
  entry("model_flash", "GLM-5.3-FlashX", ["low", "high"], "anthropic"),
] as never[];

describe("resolveToolModelSelection", () => {
  it("accepts the display name, the model ID and protocol/model, each with or without a tier", () => {
    expect(resolveToolModelSelection("GLM-5.4:high", models)).toEqual({ modelId: "model_glm", thinking: "high" });
    expect(resolveToolModelSelection("GLM-5.4", models)).toEqual({ modelId: "model_glm" });
    expect(resolveToolModelSelection("model_glm:high", models)).toEqual({ modelId: "model_glm", thinking: "high" });
    expect(resolveToolModelSelection("model_glm", models)).toEqual({ modelId: "model_glm" });
    expect(resolveToolModelSelection("anthropic/GLM-5.3-FlashX:low", models)).toEqual({ modelId: "model_flash", thinking: "low" });
    expect(resolveToolModelSelection("anthropic/GLM-5.3-FlashX", models)).toEqual({ modelId: "model_flash" });
  });

  it("ignores surrounding whitespace and splits the tier on the last colon", () => {
    expect(resolveToolModelSelection("  GLM-5.4:high  ", models)).toEqual({ modelId: "model_glm", thinking: "high" });
    expect(resolveToolModelSelection("anthropic/GLM-5.3-FlashX:high", models)).toEqual({ modelId: "model_flash", thinking: "high" });
  });

  it("refuses a name that is not in the catalogue and lists what is available", () => {
    expect(() => resolveToolModelSelection("GLM-5.9:high", models)).toThrow(/"GLM-5.9" is not a model in list_models.*GLM-5\.4 \(model_glm\)/);
  });

  it("refuses a display name that several entries share, and lists every candidate", () => {
    const shared = [...models, entry("model_glm_2", "GLM-5.4", ["high"])] as never[];
    expect(() => resolveToolModelSelection("GLM-5.4", shared)).toThrow(/display name of 2 models.*GLM-5\.4 \(model_glm\), GLM-5\.4 \(model_glm_2\)/);
    expect(resolveToolModelSelection("model_glm_2", shared)).toEqual({ modelId: "model_glm_2" });
  });

  it("refuses a tier the model does not advertise", () => {
    expect(() => resolveToolModelSelection("GLM-5.4:low", models)).toThrow(/Thinking tier "low" is not supported by GLM-5\.4\. Supported tiers: off, high\./);
  });

  it("refuses a tier written after a model that has none, and accepts that model without one", () => {
    expect(() => resolveToolModelSelection("kimi-k3:high", models)).toThrow(/not supported by kimi-k3\. Supported tiers: none/);
    expect(resolveToolModelSelection("kimi-k3", models)).toEqual({ modelId: "model_kimi" });
  });

  it("refuses a colon with no tier after it, instead of treating it as part of the name", () => {
    expect(() => resolveToolModelSelection("GLM-5.4:", models)).toThrow(/No thinking tier follows ":"/);
  });

  it("does not match a name case-insensitively, partially, or against another protocol", () => {
    for (const wrong of ["glm", "openai/GLM-5.3-FlashX", "GLM-5.4/x"]) {
      expect(() => resolveToolModelSelection(wrong, models), wrong).toThrow(/is not a model in list_models/);
    }
  });
});
