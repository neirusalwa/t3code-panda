import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";

import type { OmpSettings } from "../settings.ts";
import {
  OMP_ARGUMENTS_WITH_VALUES,
  resolveOmpLaunchArgs,
  resolveOmpProfile,
  stripConflictingOmpProfileEnv,
} from "./launch.ts";

export const ompUsageEnvironment = Effect.fn("Omp.usageEnvironment")(function* (
  environment: ProviderInstanceEnvironment | undefined,
  hostEnvironment: NodeJS.ProcessEnv,
) {
  return yield* mergeProviderInstanceEnvironment(
    environment,
    stripConflictingOmpProfileEnv(environment, hostEnvironment),
  );
});

export const OMP_FAUX_PROVIDER = "faux";
const OMP_USAGE_PROVIDER: UsageProviderKind = "omp";

const OmpScanState = Schema.Struct({ sessionId: Schema.mutableKey(Schema.String) });

const Usage = Schema.Struct({
  input: Schema.optional(Schema.Unknown),
  output: Schema.optional(Schema.Unknown),
  cacheRead: Schema.optional(Schema.Unknown),
  cacheWrite: Schema.optional(Schema.Unknown),
  cacheWrite1h: Schema.optional(Schema.Unknown),
  reasoning: Schema.optional(Schema.Unknown),
  reasoningTokens: Schema.optional(Schema.Unknown),
  cost: Schema.optional(Schema.Struct({ total: Schema.Unknown })),
});

const Identity = { id: Schema.NonEmptyString, timestamp: Schema.String };
const Model = { provider: Schema.NonEmptyString, model: Schema.NonEmptyString };

const Entry = Schema.Union([
  Schema.Struct({ type: Schema.Literal("session"), id: Schema.NonEmptyString }),
  Schema.Struct({
    ...Identity,
    type: Schema.Literal("message"),
    message: Schema.Union([
      Schema.Struct({
        ...Model,
        role: Schema.Literal("assistant"),
        responseModel: Schema.optional(Schema.NonEmptyString),
        usage: Usage,
      }),
      Schema.Struct({ role: Schema.Literal("toolResult"), usage: Usage }),
    ]),
  }),
  Schema.Struct({
    ...Identity,
    ...Model,
    type: Schema.Literals(["usage", "model_usage"]),
    usage: Usage,
  }),
  Schema.Struct({
    ...Identity,
    type: Schema.Literals(["compaction", "branch_summary"]),
    usage: Usage,
  }),
]);
const decodeEntry = Schema.decodeUnknownOption(Entry);

function parseRecord(parsed: unknown, state: typeof OmpScanState.Type): readonly UsageRecord[] {
  const decoded = decodeEntry(parsed);
  if (Option.isNone(decoded)) return [];
  const entry = decoded.value;
  if (entry.type === "session") {
    state.sessionId = entry.id;
    return [];
  }
  const timestampMs = parseTimestampMs(entry.timestamp);
  if (timestampMs === null) return [];
  const source = entry.type === "message" ? entry.message : entry;
  if ("provider" in source && source.provider === OMP_FAUX_PROVIDER) return [];
  const usage = source.usage;
  const rateModel =
    "model" in source
      ? "responseModel" in source
        ? (source.responseModel ?? source.model)
        : source.model
      : undefined;
  const model = "provider" in source ? `${source.provider}/${rateModel}` : "Tools/summaries";
  const outputTokens = tokenCount(usage.output);
  const rawReasoning = tokenCount(usage.reasoningTokens ?? usage.reasoning);
  const totals = {
    uncachedInputTokens: tokenCount(usage.input),
    cachedInputTokens: tokenCount(usage.cacheRead),
    cacheCreationTokens: tokenCount(usage.cacheWrite),
    outputTokens,
    reasoningTokens: Math.min(outputTokens, rawReasoning),
  };
  const cacheCreation1hTokens = Math.min(
    totals.cacheCreationTokens,
    tokenCount(usage.cacheWrite1h),
  );
  const cost = usage.cost?.total;
  const reportedCostUsd =
    typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : null;
  if (totalTokens(totals) === 0 && reportedCostUsd === null) return [];
  return [
    {
      provider: OMP_USAGE_PROVIDER,
      timestampMs,
      model,
      ...(rateModel === undefined ? {} : { rateModel }),
      sessionId: state.sessionId,
      totals,
      ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}),
      reportedCostUsd,
      speed: "standard",
      dedupeKey: JSON.stringify(["omp", entry.id, entry.timestamp, model]),
    },
  ];
}

export const ompUsageFormat: TranscriptUsageFormat<typeof OmpScanState.Type> = {
  selectFields: {
    type: true,
    id: true,
    timestamp: true,
    provider: true,
    model: true,
    usage: true,
    message: { role: true, provider: true, model: true, responseModel: true, usage: true },
  },
  usageMarkers: ['"usage"', '"session"', '"model_usage"'],
  parseLine: (line, state) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return [];
    }
    return parseRecord(parsed, state);
  },
  parseProjected: parseRecord,
  state: { initial: () => ({ sessionId: "" }), schema: OmpScanState },
};

export type OmpUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const ompUsageReader: ProviderUsageReader<OmpSettings, OmpUsageReaderEnv> = {
  kind: "transcripts",
  provider: OMP_USAGE_PROVIDER,
  format: ompUsageFormat,
  sessionIdOf: (file) => /(?:^|[\\/])[^\\/_]*_([^\\/]+)\.jsonl$/u.exec(file)?.[1],
  rateModel: (model) => {
    const slash = model.indexOf("/");
    return slash >= 0 ? model.slice(slash + 1) : model;
  },
  directories: Effect.fn("ompUsageReader.directories")(function* ({ config, environment }) {
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const launchHome = ompHome(environment, home, platform);
    const sessionDirArg = config === undefined ? undefined : ompLaunchSessionDir(config.launchArgs);
    const launchDir =
      sessionDirArg === undefined ? undefined : expandHomePath(sessionDirArg, launchHome);
    return [
      ...(launchDir !== undefined && path.isAbsolute(launchDir)
        ? [{ dir: path.resolve(launchDir) }]
        : []),
      { dir: yield* resolveOmpSessionsDir(environment, launchHome, config?.profile) },
    ];
  }),
};

export function ompLaunchSessionDir(launchArgs: string): string | undefined {
  const resolved = resolveOmpLaunchArgs(launchArgs);
  if (!resolved.ok) return undefined;
  let sessionDir: string | undefined;
  for (let index = 0; index < resolved.args.length; index += 1) {
    const arg = resolved.args[index];
    if (arg === undefined || !OMP_ARGUMENTS_WITH_VALUES.has(arg)) continue;
    index += 1;
    if (arg === "--session-dir") sessionDir = resolved.args[index] || undefined;
  }
  return sessionDir;
}

export function ompHome(
  environment: NodeJS.ProcessEnv,
  hostHome: string,
  platform: NodeJS.Platform,
): string {
  return (platform === "win32" ? environment.USERPROFILE : environment.HOME) || hostHome;
}

const decodeOmpSessionDirSetting = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ sessionDir: Schema.optional(Schema.String) })),
);

/**
 * Resolves OMP's session JSONL directory matching OMP's own lookup:
 * - Named profiles live under `<configRoot>/profiles/<profile>/agent/sessions` (ignoring PI_CODING_AGENT_DIR).
 * - Default profile checks `PI_CODING_AGENT_SESSION_DIR`, then `PI_CODING_AGENT_DIR`, then `<configRoot>/agent/sessions`.
 */
export const resolveOmpSessionsDir = Effect.fn("resolveOmpSessionsDir")(function* (
  environment: NodeJS.ProcessEnv,
  home: string,
  profile?: string,
) {
  const path = yield* Path.Path;
  const effectiveProfile = resolveOmpProfile(profile, environment);
  const configRoot = path.resolve(
    environment.PI_CONFIG_DIR
      ? expandHomePath(environment.PI_CONFIG_DIR, home)
      : path.join(home, ".omp"),
  );

  if (effectiveProfile !== undefined) {
    return path.join(configRoot, "profiles", effectiveProfile, "agent", "sessions");
  }

  const sessionDirEnv = environment.PI_CODING_AGENT_SESSION_DIR;
  if (sessionDirEnv) return path.resolve(expandHomePath(sessionDirEnv, home));

  const agentDirEnv = environment.PI_CODING_AGENT_DIR;
  const agentDir = path.resolve(
    agentDirEnv ? expandHomePath(agentDirEnv, home) : path.join(configRoot, "agent"),
  );
  const settings = yield* (yield* FileSystem.FileSystem)
    .readFileString(path.join(agentDir, "settings.json"))
    .pipe(Effect.orElseSucceed(() => ""));
  const configured = Option.getOrUndefined(decodeOmpSessionDirSetting(settings))?.sessionDir;
  const settingsDir = configured ? expandHomePath(configured, home) : undefined;
  if (settingsDir !== undefined && path.isAbsolute(settingsDir)) return path.resolve(settingsDir);
  return path.join(agentDir, "sessions");
});
