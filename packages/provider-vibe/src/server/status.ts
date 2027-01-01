import type { ModelCapabilities } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderAuth, ServerProviderModel } from "@t3tools/contracts/server";
import {
  buildSelectOptionDescriptor,
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { VibeSettings } from "../settings.ts";
import { VIBE_SUPPORTED_RUNTIME_MODES } from "./capabilities.ts";

const VIBE_DRIVER_KIND = ProviderDriverKind.make("vibe");
const VIBE_PRESENTATION = {
  displayName: "Vibe",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
  supportedRuntimeModes: VIBE_SUPPORTED_RUNTIME_MODES,
  supportsConversationRollback: false,
} as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const VIBE_DEFAULT_MODEL_SLUG = "default";
const VIBE_BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: VIBE_DEFAULT_MODEL_SLUG,
    name: "Vibe default",
    isCustom: false,
    isDefault: true,
    capabilities: EMPTY_CAPABILITIES,
  },
];
const MISTRAL_API_KEY_ENV = "MISTRAL_API_KEY";
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const APP_SERVER_PROBE_TIMEOUT_MS = 8_000;
const APP_SERVER_ARGS = ["--no-target-preload", "--disable-external-monitoring"] as const;

const THINKING_LABELS: Readonly<Record<string, string>> = {
  off: "Off",
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  max: "Max",
};

const VibeModelConfig = Schema.Struct({
  name: Schema.String,
  alias: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.NullOr(Schema.String)),
  thinking: Schema.optional(Schema.NullOr(Schema.String)),
  thinkingLevels: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  maxContextLength: Schema.optional(Schema.NullOr(Schema.Number)),
  supportsImages: Schema.optional(Schema.NullOr(Schema.Boolean)),
  requires: Schema.optional(Schema.Unknown),
});

const VibeConfigReadResult = Schema.Struct({
  config: Schema.Struct({
    activeModel: Schema.optional(Schema.NullOr(VibeModelConfig)),
    defaultModelAlias: Schema.optional(Schema.NullOr(Schema.String)),
    defaultApprovalPolicy: Schema.optional(Schema.NullOr(Schema.String)),
    defaultAgent: Schema.optional(Schema.NullOr(Schema.String)),
    models: Schema.optional(Schema.Array(VibeModelConfig)),
  }),
});
const decodeVibeConfigReadResult = Schema.decodeUnknownOption(VibeConfigReadResult);

const JsonRpcLine = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.Unknown),
  }),
);
const decodeJsonRpcLine = Schema.decodeUnknownOption(JsonRpcLine);

export interface ParsedVibeAppServerConfig {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly defaultModelAlias?: string;
  readonly defaultApprovalPolicy?: string;
  readonly defaultAgent?: string;
  readonly maxContextLengthByModel: ReadonlyMap<string, number>;
}

function formatThinkingLabel(level: string): string {
  const normalized = level.trim().toLowerCase();
  return (
    THINKING_LABELS[normalized] ??
    (level.length > 0 ? `${level.charAt(0).toUpperCase()}${level.slice(1)}` : level)
  );
}

function buildVibeModelCapabilities(
  thinkingLevels: ReadonlyArray<string> | null | undefined,
  defaultThinking: string | null | undefined,
): ModelCapabilities {
  const levels = (thinkingLevels ?? [])
    .map((level) => level.trim())
    .filter((level, index, array) => level.length > 0 && array.indexOf(level) === index);
  if (levels.length === 0) return EMPTY_CAPABILITIES;
  const activeLevel = defaultThinking?.trim();
  return createModelCapabilities({
    optionDescriptors: [
      {
        ...buildSelectOptionDescriptor({
          id: "thinking",
          label: "Thinking",
          options: levels.map((level) => ({
            value: level,
            label: formatThinkingLabel(level),
            isDefault: level === activeLevel,
          })),
        }),
        role: "reasoning",
      },
    ],
  });
}

/**
 * Converts a passive `vibe-app-server` `config/read` result into T3
 * `ServerProviderModel` entries, omitting plan-locked (`requires != null`)
 * models that Vibe ACP refuses at runtime.
 */
export function parseVibeAppServerConfig(raw: unknown): ParsedVibeAppServerConfig | undefined {
  const decoded = decodeVibeConfigReadResult(raw);
  if (Option.isNone(decoded)) return undefined;
  const { config } = decoded.value;
  const activeAlias =
    config.activeModel?.alias?.trim() ||
    config.defaultModelAlias?.trim() ||
    config.activeModel?.name.trim();
  const candidates =
    config.models && config.models.length > 0
      ? config.models
      : config.activeModel != null
        ? [config.activeModel]
        : [];
  const models: Array<ServerProviderModel> = [];
  const maxContextLengthByModel = new Map<string, number>();
  const seen = new Set<string>();

  for (const entry of candidates) {
    if (entry.requires != null) continue;
    const slug = (entry.alias ?? entry.name).trim();
    if (slug.length === 0 || seen.has(slug)) continue;
    seen.add(slug);
    const displayName = entry.displayName?.trim() || slug;
    const rawName = entry.name.trim();
    const aliases = rawName.length > 0 && rawName !== slug ? [rawName] : undefined;
    if (
      typeof entry.maxContextLength === "number" &&
      Number.isFinite(entry.maxContextLength) &&
      entry.maxContextLength > 0
    ) {
      maxContextLengthByModel.set(slug, Math.trunc(entry.maxContextLength));
    }
    models.push({
      slug,
      name: displayName,
      ...(aliases === undefined ? {} : { aliases }),
      isCustom: false,
      ...(slug === activeAlias ? { isDefault: true } : {}),
      capabilities: buildVibeModelCapabilities(entry.thinkingLevels, entry.thinking),
    });
  }

  if (models.length === 0) return undefined;
  if (!models.some((model) => model.isDefault) && models[0] !== undefined) {
    models[0] = { ...models[0], isDefault: true };
  }
  const defaultApprovalPolicy = config.defaultApprovalPolicy?.trim();
  const defaultAgent = config.defaultAgent?.trim();
  return {
    models,
    ...(activeAlias ? { defaultModelAlias: activeAlias } : {}),
    ...(defaultApprovalPolicy ? { defaultApprovalPolicy } : {}),
    ...(defaultAgent ? { defaultAgent } : {}),
    maxContextLengthByModel,
  };
}

const vibeModels = (
  settings: VibeSettings,
  listed: ReadonlyArray<ServerProviderModel> = VIBE_BUILT_IN_MODELS,
) => providerModelsFromSettings(listed, settings.customModels, EMPTY_CAPABILITIES);

const snapshot = (
  settings: VibeSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  listed?: ReadonlyArray<ServerProviderModel>,
): ServerProviderDraft => ({
  ...buildServerProvider({
    driver: VIBE_DRIVER_KIND,
    presentation: VIBE_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: vibeModels(settings, listed),
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe,
  }),
  supportsTextGeneration: false,
});

export const buildInitialVibeProviderSnapshot = Effect.fn(
  "VibeProvider.buildInitialVibeProviderSnapshot",
)(function* (settings: VibeSettings): Effect.fn.Return<ServerProviderDraft> {
  const now = yield* DateTime.now;
  return snapshot(settings, DateTime.formatIso(now), {
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled
      ? "Checking Mistral Vibe CLI availability..."
      : "Mistral Vibe is disabled in T3 Code settings.",
  });
});

const runVibeAcpCli = Effect.fn("VibeProvider.runVibeAcpCli")(function* (
  settings: VibeSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const command = settings.binaryPath || "vibe-acp";
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      extendEnv: false,
      shell: spawnCommand.shell,
    }),
  );
});

const textEncoder = new TextEncoder();

function jsonRpcFrame(payload: unknown): Uint8Array {
  return textEncoder.encode(`${JSON.stringify(payload)}\n`);
}

/**
 * Passively reads `config/read` from `vibe-app-server` over newline-delimited
 * JSON-RPC without creating a session or starting any MCP server.
 */
export const probeVibeAppServerConfig = Effect.fn("VibeProvider.probeVibeAppServerConfig")(
  function* (settings: VibeSettings, environment: NodeJS.ProcessEnv) {
    const command = settings.appServerBinaryPath || "vibe-app-server";
    const resolved = yield* resolveSpawnCommand(command, APP_SERVER_ARGS, {
      env: environment,
    }).pipe(Effect.option);
    if (Option.isNone(resolved)) return undefined;

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner
      .spawn(
        ChildProcess.make(resolved.value.command, resolved.value.args, {
          env: environment,
          extendEnv: false,
          shell: resolved.value.shell,
          forceKillAfter: "1 second",
        }),
      )
      .pipe(Effect.option);
    if (Option.isNone(child)) return undefined;

    const handle = child.value;
    const stdinQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    let raw: unknown;

    yield* Stream.fromQueue(stdinQueue).pipe(
      Stream.run(handle.stdin),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* Stream.runDrain(handle.stderr).pipe(Effect.ignore, Effect.forkScoped);

    // Vibe rejects unknown fields such as `protocolVersion` on `initialize`.
    yield* Queue.offer(
      stdinQueue,
      jsonRpcFrame({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "t3-code", version: "0.0.1" } },
      }),
    );

    let initializedSent = false;
    yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.takeUntilEffect((line) =>
        Effect.gen(function* () {
          const parsed = Option.getOrUndefined(decodeJsonRpcLine(line.trim()));
          if (parsed === undefined) return false;
          if (parsed.id === 1) {
            if (parsed.error !== undefined) {
              return true;
            }
            if (!initializedSent) {
              initializedSent = true;
              yield* Queue.offer(
                stdinQueue,
                jsonRpcFrame({ jsonrpc: "2.0", method: "initialized", params: {} }),
              );
              yield* Queue.offer(
                stdinQueue,
                jsonRpcFrame({ jsonrpc: "2.0", id: 2, method: "config/read", params: {} }),
              );
            }
            return false;
          }
          if (parsed.id === 2) {
            raw = parsed.error === undefined ? parsed.result : undefined;
            return true;
          }
          return false;
        }),
      ),
      Stream.runDrain,
      Effect.ignore,
    );

    yield* Queue.end(stdinQueue);
    return parseVibeAppServerConfig(raw);
  },
  Effect.scoped,
);

function vibePassiveAuth(environment: NodeJS.ProcessEnv): ServerProviderAuth {
  if (environment[MISTRAL_API_KEY_ENV]?.trim()) {
    return { status: "authenticated", type: "api_key", label: "Mistral API key" };
  }
  return { status: "unknown" };
}

export const checkVibeProviderStatus = Effect.fn("checkVibeProviderStatus")(function* (
  settings: VibeSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Mistral Vibe is disabled in T3 Code settings.",
    });
  }

  const probeEnvironment = providerProbeEnvironment(environment);
  const versionResult = yield* runVibeAcpCli(settings, ["--version"], probeEnvironment).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("vibe", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );
  if (Result.isFailure(versionResult) || Option.isNone(versionResult.success)) {
    const missing = Result.isFailure(versionResult) && isCommandMissingCause(versionResult.failure);
    return snapshot(settings, checkedAt, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "Mistral Vibe CLI (`vibe-acp`) is not installed or not on PATH."
        : "Failed to run `vibe-acp --version`.",
    });
  }
  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message: "Mistral Vibe CLI is installed but failed to run.",
    });
  }

  const discovered = yield* probeVibeAppServerConfig(settings, probeEnvironment).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("vibe", APP_SERVER_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

  return snapshot(
    settings,
    checkedAt,
    {
      installed: true,
      version,
      status: "ready",
      auth: vibePassiveAuth(environment),
    },
    discovered?.models,
  );
});
