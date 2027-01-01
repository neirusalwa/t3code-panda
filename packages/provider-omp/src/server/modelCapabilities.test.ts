import { assert, describe, it } from "@effect/vitest";

import {
  clampOmpThinkingLevel,
  ompModelCapabilities,
  supportedOmpThinkingLevelsFromModel,
} from "./modelCapabilities.ts";

describe("ompModelCapabilities", () => {
  it("projects thinking.efforts honestly without advertising unsupported levels", () => {
    const deepseek = {
      id: "deepseek/deepseek-v4.1-flash",
      provider: "stencil",
      reasoning: true,
      thinking: { efforts: ["low", "high", "max"], mode: "effort" },
      serviceTiers: [],
    };
    assert.deepEqual(supportedOmpThinkingLevelsFromModel(deepseek), [
      "off",
      "auto",
      "low",
      "high",
      "max",
    ]);

    const capabilities = ompModelCapabilities(deepseek, "high");
    const thinking = capabilities.optionDescriptors?.find((d) => d.id === "thinking");
    assert.isDefined(thinking);
    assert.equal(thinking?.type, "select");
    assert.equal(thinking?.role, "reasoning");
    if (thinking?.type === "select") {
      assert.deepEqual(
        thinking.options.map((o) => o.id),
        ["off", "auto", "low", "high", "max"],
      );
      assert.equal(thinking.options.find((o) => o.isDefault)?.id, "high");
    }
    assert.isUndefined(capabilities.optionDescriptors?.find((d) => d.id === "serviceTier"));
  });

  it("clamps requested thinking levels to the nearest supported effort", () => {
    const available = ["off", "auto", "low", "high", "max"] as const;
    assert.equal(clampOmpThinkingLevel("medium", available), "high");
    assert.equal(clampOmpThinkingLevel("xhigh", available), "max");
    assert.equal(clampOmpThinkingLevel("auto", available), "auto");
  });

  it("exposes serviceTier choices when a model advertises them and stays empty for non-reasoning models", () => {
    const nonReasoningWithTiers = {
      id: "gpt-4.1",
      provider: "openai",
      reasoning: false,
      serviceTiers: [{ id: "flex", name: "Flex" }, "priority"],
    };
    const capabilities = ompModelCapabilities(nonReasoningWithTiers, undefined);
    assert.isUndefined(capabilities.optionDescriptors?.find((d) => d.id === "thinking"));
    const tier = capabilities.optionDescriptors?.find((d) => d.id === "serviceTier");
    assert.equal(tier?.type, "select");
    if (tier?.type === "select") {
      assert.deepEqual(
        tier.options.map((o) => o.id),
        ["default", "flex", "priority"],
      );
    }
  });
});
