import type {
  ModelCapabilities,
  ProviderOptionChoice,
  ProviderOptionDescriptor,
} from "@t3tools/contracts/model";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Predicate from "effect/Predicate";

export const OMP_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "persistent",
  "auto",
] as const;

export type OmpThinkingLevel = (typeof OMP_THINKING_LEVELS)[number];

const OMP_EFFORT_ORDER = [
  "off",
  "auto",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "persistent",
] as const;

const OMP_THINKING_LEVEL_LABELS: Record<OmpThinkingLevel, string> = {
  off: "Off",
  auto: "Auto",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  persistent: "Persistent",
};

export function isOmpThinkingLevel(value: string): value is OmpThinkingLevel {
  return OMP_THINKING_LEVELS.some((level) => level === value);
}

export const EMPTY_OMP_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

export const OMP_STANDARD_SERVICE_TIER = "default";

/**
 * Projects OMP's model metadata (`thinking.efforts`, `serviceTiers`) into T3's
 * `ModelCapabilities` option descriptors without advertising unsupported levels.
 */
export function ompModelCapabilities(
  model: unknown,
  defaultThinkingLevel: unknown,
): ModelCapabilities {
  const optionDescriptors = [
    thinkingDescriptor(model, defaultThinkingLevel),
    serviceTierDescriptor(model),
  ].filter(Predicate.isNotUndefined);
  return optionDescriptors.length === 0
    ? EMPTY_OMP_MODEL_CAPABILITIES
    : createModelCapabilities({ optionDescriptors });
}

export function supportedOmpThinkingLevelsFromModel(
  model: unknown,
): ReadonlyArray<OmpThinkingLevel> {
  const thinking = recordField(model, "thinking");
  const rawEfforts = recordField(thinking, "efforts");
  if (Array.isArray(rawEfforts)) {
    const allowed = new Set<OmpThinkingLevel>();
    for (const effort of rawEfforts) {
      if (typeof effort === "string" && isOmpThinkingLevel(effort)) {
        allowed.add(effort);
      }
    }
    if (allowed.size === 0) return [];
    allowed.add("off");
    allowed.add("auto");
    return OMP_EFFORT_ORDER.filter((level) => allowed.has(level));
  }
  if (recordField(model, "reasoning") !== true) return [];
  return ["off", "auto", "minimal", "low", "medium", "high"];
}

function thinkingDescriptor(
  model: unknown,
  defaultThinkingLevel: unknown,
): ProviderOptionDescriptor | undefined {
  const levels = supportedOmpThinkingLevelsFromModel(model);
  if (levels.length === 0) return undefined;
  const defaultLevel = clampOmpThinkingLevel(defaultThinkingLevel, levels);
  return {
    id: "thinking",
    label: "Thinking",
    type: "select",
    role: "reasoning",
    options: levels.map((level): ProviderOptionChoice => ({
      id: level,
      label: OMP_THINKING_LEVEL_LABELS[level],
      ...(level === defaultLevel ? { isDefault: true } : {}),
    })),
  };
}

function serviceTierDescriptor(model: unknown): ProviderOptionDescriptor | undefined {
  const tiers = recordField(model, "serviceTiers");
  if (!Array.isArray(tiers) || tiers.length === 0) return undefined;
  const seen = new Set<string>([OMP_STANDARD_SERVICE_TIER]);
  const options: Array<ProviderOptionChoice> = [];
  for (const tier of tiers) {
    if (typeof tier === "string") {
      const id = tier.trim();
      if (id.length === 0 || seen.has(id)) continue;
      seen.add(id);
      options.push({ id, label: id });
      continue;
    }
    const id = recordField(tier, "id");
    if (typeof id !== "string" || id.trim() === "" || seen.has(id)) continue;
    seen.add(id);
    const name = recordField(tier, "name");
    const description = recordField(tier, "description");
    options.push({
      id,
      label: typeof name === "string" && name.trim() !== "" ? name : id,
      ...(typeof description === "string" && description.trim() !== "" ? { description } : {}),
    });
  }
  if (options.length === 0) return undefined;
  return {
    id: "serviceTier",
    label: "Service Tier",
    type: "select",
    options: [{ id: OMP_STANDARD_SERVICE_TIER, label: "Standard", isDefault: true }, ...options],
    currentValue: OMP_STANDARD_SERVICE_TIER,
  };
}

const ORDERED_EFFORT_STEPS: ReadonlyArray<OmpThinkingLevel> = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "persistent",
];

export function clampOmpThinkingLevel(
  input: unknown,
  availableLevels: ReadonlyArray<OmpThinkingLevel>,
): OmpThinkingLevel | undefined {
  if (typeof input !== "string" || availableLevels.length === 0) return undefined;
  const exact = availableLevels.find((level) => level === input);
  if (exact !== undefined) return exact;
  const requestedIndex = ORDERED_EFFORT_STEPS.findIndex((level) => level === input);
  if (requestedIndex === -1) return availableLevels[0];
  for (let index = requestedIndex + 1; index < ORDERED_EFFORT_STEPS.length; index += 1) {
    const higher = availableLevels.find((level) => level === ORDERED_EFFORT_STEPS[index]);
    if (higher !== undefined) return higher;
  }
  for (let index = requestedIndex - 1; index >= 0; index -= 1) {
    const lower = availableLevels.find((level) => level === ORDERED_EFFORT_STEPS[index]);
    if (lower !== undefined) return lower;
  }
  return availableLevels[0];
}

function recordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}
