import { describe, expect, it } from "vitest";
import { resolveToolModelSelection } from "./session-tools";

const models = [
  {
    id: "model_glm",
    model: "GLM-5.4",
    provider_name: "provider",
    definition: { usage_notes: "适合长上下文任务" },
    thinking_options: [{ value: "off", label: "off" }, { value: "high", label: "high" }],
  },
] as never;

describe("resolveToolModelSelection", () => {
  it("splits a supported thinking tier from the stable model ID", () => {
    expect(resolveToolModelSelection("model_glm:high", models)).toEqual({ modelId: "model_glm", thinking: "high" });
  });

  it("keeps a bare model ID valid", () => {
    expect(resolveToolModelSelection("model_glm", models)).toEqual({ modelId: "model_glm" });
  });

  it("rejects a display name with a thinking suffix", () => {
    expect(() => resolveToolModelSelection("GLM-5.4:high", models)).toThrow(/exact model_id/);
  });

  it("rejects a tier that the model does not advertise", () => {
    expect(() => resolveToolModelSelection("model_glm:low", models)).toThrow(/not supported/);
  });
});
