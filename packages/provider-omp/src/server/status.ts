import type { CustomModelSetting } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import {
  brokenVersionDetail,
  noCompatibilityPolicy,
  type ProviderCompatibilityLookup,
} from "@t3tools/provider-core/server/compatibility";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { causeErrorTag } from "@t3tools/shared/observability";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { OmpSettings } from "../settings.ts";
import {
  parseOmpDiscoveredCommands,
  withOmpBuiltinSlashCommands,
  type OmpDiscoveredCommands,
} from "./commands.ts";
import { buildOmpRpcLaunch, resolveOmpLaunchArgs, stripAmbientOmpCredentials } from "./launch.ts";
import { EMPTY_OMP_MODEL_CAPABILITIES, ompModelCapabilities } from "./modelCapabilities.ts";
import {
  makeOmpRpcConnection,
  OmpRpcError,
  OmpRpcTimeoutError,
  ompRecordField as recordField,
  ompRecordString as recordString,
} from "./rpc.ts";
import { probeOmpUsageLimitsWithAccess } from "./usageLimits.ts";

const OMP_PRESENTATION = {
  displayName: "OMP",
  showInteractionModeToggle: false,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
  reportsContextWindow: true,
  supportsConversationRollback: false,
} as const;

const VERSION_PROBE_TIMEOUT_MS = 10_000;
const OMP_RPC_DISCOVERY_TIMEOUT_MS = 30_000;
const OMP_READY_WAIT_MS = 5_000;

const OMP_DEFAULT_MODEL: ServerProviderModel = {
  slug: "default",
  name: "OMP default",
  isCustom: false,
  capabilities: EMPTY_OMP_MODEL_CAPABILITIES,
};

interface OmpDiscovery extends OmpDiscoveredCommands {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly defaultModelCapabilities: ServerProviderModel["capabilities"];
  readonly authenticated: boolean;
}

const OMP_LOGGED_RPC_OPERATIONS = new Set([
  "spawn",
  "read",
  "write",
  "exit",
  "terminate",
  "negotiate_protocol",
  "get_state",
  "get_available_models",
  "get_available_commands",
]);

function ompModelsFromSettings(
  customModels: ReadonlyArray<CustomModelSetting> | undefined,
  discovered: ReadonlyArray<ServerProviderModel> = [],
  defaultModelCapabilities: ServerProviderModel["capabilities"] = OMP_DEFAULT_MODEL.capabilities,
): ReadonlyArray<ServerProviderModel> {
  return providerModelsFromSettings(
    [{ ...OMP_DEFAULT_MODEL, capabilities: defaultModelCapabilities }, ...discovered],
    customModels ?? [],
    EMPTY_OMP_MODEL_CAPABILITIES,
  );
}

export function parseOmpDiscoveredModels(
  data: unknown,
  state: unknown,
): Result.Result<ReadonlyArray<ServerProviderModel>, OmpRpcError> {
  const models = recordField(data, "models");
  if (!Array.isArray(models)) {
    return Result.fail(
      new OmpRpcError({ operation: "get_available_models", detail: "Invalid model inventory" }),
    );
  }
  const activeModel = recordField(state, "model");
  const activeProvider = recordString(activeModel, "provider");
  const activeModelId = recordString(activeModel, "id");
  const activeThinkingLevel =
    recordString(state, "configuredThinkingLevel") ?? recordString(state, "thinkingLevel");
  const seen = new Set<string>();
  const parsed: Array<ServerProviderModel> = [];
  for (const model of models) {
    const provider = recordString(model, "provider");
    const id = recordString(model, "id");
    if (provider === undefined || id === undefined || provider.trim() === "" || id.trim() === "") {
      return Result.fail(
        new OmpRpcError({ operation: "get_available_models", detail: "Invalid model identity" }),
      );
    }
    const slug = `${provider}/${id}`;
    if (seen.has(slug)) continue;
    seen.add(slug);
    parsed.push({
      slug,
      name: recordString(model, "name") ?? slug,
      subProvider: provider,
      isCustom: false,
      capabilities: ompModelCapabilities(
        model,
        provider === activeProvider && id === activeModelId ? activeThinkingLevel : undefined,
      ),
    });
  }
  return Result.succeed(parsed);
}

/**
 * Spawns a passive ephemeral `omp --mode rpc-ui --no-session --no-tools --no-title` probe
 * so MCP servers, hooks, and login flows are never started during status checks.
 */
const makeOmpDiscoveryConnection = Effect.fnUntraced(function* (
  ompSettings: OmpSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
) {
  const launch = buildOmpRpcLaunch({
    settings: ompSettings,
    launchArgs,
    environment,
    ephemeral: true,
    disableTools: true,
  });
  const connection = yield* makeOmpRpcConnection({
    command: ompSettings.binaryPath || "omp",
    args: launch.args,
    cwd,
    env: launch.env,
  });
  yield* Stream.fromQueue(connection.events).pipe(
    Stream.runDrain,
    Effect.ignore,
    Effect.forkScoped,
  );
  const ready = yield* connection
    .awaitReady(OMP_READY_WAIT_MS)
    .pipe(Effect.orElseSucceed(() => undefined));
  if (ready?.supportedProtocolVersions.includes(2)) {
    yield* connection
      .request({ type: "negotiate_protocol", protocolVersion: 2 }, 5_000)
      .pipe(Effect.ignore);
  }
  return connection;
});

const readOmpInventory = Effect.fn("OmpProviderStatus.readOmpInventory")(function* (
  ompSettings: OmpSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  timeoutMs: number,
  cwd?: string,
) {
  const connection = yield* makeOmpDiscoveryConnection(ompSettings, environment, launchArgs, cwd);
  const stateData = yield* connection.request({ type: "get_state" }, timeoutMs);
  const modelsData = yield* connection.request({ type: "get_available_models" }, timeoutMs);
  // OMP pushes available_commands_update at startup; only fall back to get_available_commands if absent.
  const pushedCommands = yield* connection.latestCommands;
  const commandsData =
    pushedCommands !== undefined
      ? pushedCommands
      : yield* connection
          .request({ type: "get_available_commands" }, timeoutMs)
          .pipe(Effect.orElseSucceed(() => undefined));
  return { stateData, modelsData, commandsData };
}, Effect.scoped);

const discoverOmpViaRpc = Effect.fn("OmpProviderStatus.discoverOmpViaRpc")(function* (
  ompSettings: OmpSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
) {
  const timeoutMs = resolveProviderProbeTimeoutMs("omp", OMP_RPC_DISCOVERY_TIMEOUT_MS, environment);
  const { stateData, modelsData, commandsData } = yield* readOmpInventory(
    ompSettings,
    environment,
    launchArgs,
    timeoutMs,
    cwd,
  );
  const discoveredModels = yield* Effect.fromResult(
    parseOmpDiscoveredModels(modelsData, stateData),
  );
  const { slashCommands, skills } = parseOmpDiscoveredCommands(commandsData);
  const activeModel = recordField(stateData, "model");
  const activeProvider = recordString(activeModel, "provider");
  const activeModelId = recordString(activeModel, "id");
  const activeSlug =
    activeProvider !== undefined && activeModelId !== undefined
      ? `${activeProvider}/${activeModelId}`
      : undefined;
  return {
    models: discoveredModels,
    defaultModelCapabilities:
      (activeSlug === undefined
        ? undefined
        : discoveredModels.find((model) => model.slug === activeSlug)?.capabilities) ??
      OMP_DEFAULT_MODEL.capabilities,
    slashCommands: withOmpBuiltinSlashCommands(slashCommands),
    skills,
    authenticated: discoveredModels.length > 0,
  } satisfies OmpDiscovery;
});

export const discoverOmpCommandsForCwd = Effect.fn("discoverOmpCommandsForCwd")(
  function* (ompSettings: OmpSettings, environment: NodeJS.ProcessEnv, cwd: string) {
    const launchArgs = resolveOmpLaunchArgs(ompSettings.launchArgs);
    if (!launchArgs.ok) {
      return yield* new OmpRpcError({ operation: "launch", detail: launchArgs.message });
    }
    const timeoutMs = resolveProviderProbeTimeoutMs(
      "omp",
      OMP_RPC_DISCOVERY_TIMEOUT_MS,
      environment,
    );
    const connection = yield* makeOmpDiscoveryConnection(
      ompSettings,
      providerProbeEnvironment(environment),
      launchArgs.args,
      cwd,
    );
    const pushed = yield* connection.latestCommands;
    const commandsData =
      pushed !== undefined
        ? pushed
        : yield* connection.request({ type: "get_available_commands" }, timeoutMs);
    const { slashCommands, skills } = parseOmpDiscoveredCommands(commandsData);
    return { slashCommands: withOmpBuiltinSlashCommands(slashCommands), skills };
  },
  Effect.scoped,
  (effect, _settings, environment) => {
    const timeoutMs = resolveProviderProbeTimeoutMs(
      "omp",
      OMP_RPC_DISCOVERY_TIMEOUT_MS,
      environment,
    );
    return effect.pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () => Effect.fail(new OmpRpcTimeoutError({ operation: "discovery", timeoutMs })),
      }),
    );
  },
);

export const runOmpVersionCommand = Effect.fn("OmpProviderStatus.runOmpVersionCommand")(function* (
  ompSettings: Pick<OmpSettings, "binaryPath">,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const command = ompSettings.binaryPath || "omp";
  const spawnCommand = yield* resolveSpawnCommand(command, ["--version"], {
    env: environment,
  });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      extendEnv: false,
      shell: spawnCommand.shell,
      ...(cwd === undefined ? {} : { cwd }),
    }),
  );
});

export const buildInitialOmpProviderSnapshot = Effect.fn(
  "OmpProviderStatus.buildInitialOmpProviderSnapshot",
)(function* (ompSettings: OmpSettings): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
  const models = ompModelsFromSettings(ompSettings.customModels);
  if (!ompSettings.enabled) {
    return buildServerProvider({
      presentation: OMP_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "OMP is disabled in T3 Code settings.",
      },
    });
  }
  return buildServerProvider({
    presentation: OMP_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Checking OMP CLI availability...",
    },
  });
});

export const checkOmpProviderStatus = Effect.fn("checkOmpProviderStatus")(function* (
  ompSettings: OmpSettings,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  compatibility: ProviderCompatibilityLookup = noCompatibilityPolicy,
  usageAccess: Effect.Effect<boolean> = Effect.succeed(false),
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = ompModelsFromSettings(ompSettings.customModels);

  if (!ompSettings.enabled) {
    return buildServerProvider({
      presentation: OMP_PRESENTATION,
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "OMP is disabled in T3 Code settings.",
      },
    });
  }

  const resolvedEnvironment =
    environment ?? stripAmbientOmpCredentials(yield* HostProcess.Environment);
  const probeEnvironment = providerProbeEnvironment(resolvedEnvironment);
  const versionResult = yield* runOmpVersionCommand(ompSettings, probeEnvironment, cwd).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("omp", VERSION_PROBE_TIMEOUT_MS, resolvedEnvironment),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("OMP CLI health check failed.", { errorTag: error._tag });
    return buildServerProvider({
      presentation: OMP_PRESENTATION,
      enabled: ompSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? "OMP CLI (`omp`) is not installed or not on PATH. Install with `npm install -g @oh-my-pi/pi-coding-agent`."
          : "Failed to execute OMP CLI health check.",
      },
    });
  }

  if (Option.isNone(versionResult.success)) {
    return buildServerProvider({
      presentation: OMP_PRESENTATION,
      enabled: ompSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "OMP CLI is installed but timed out while running `omp --version`.",
      },
    });
  }

  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return buildServerProvider({
      presentation: OMP_PRESENTATION,
      enabled: ompSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: "OMP CLI is installed but failed to run.",
      },
    });
  }

  if (version === null) {
    return buildServerProvider({
      presentation: OMP_PRESENTATION,
      enabled: ompSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message:
          "T3 Code could not determine the OMP version. Update OMP, then refresh its status.",
      },
    });
  }

  const broken = brokenVersionDetail({
    name: "OMP",
    version,
    advisory: yield* compatibility(ProviderDriverKind.make("omp"), version),
  });
  if (broken !== undefined) {
    return buildServerProvider({
      presentation: OMP_PRESENTATION,
      enabled: ompSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: broken,
      },
    });
  }

  const resolvedLaunchArgs = resolveOmpLaunchArgs(ompSettings.launchArgs);
  if (!resolvedLaunchArgs.ok) {
    return buildServerProvider({
      presentation: OMP_PRESENTATION,
      enabled: ompSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: resolvedLaunchArgs.message,
      },
    });
  }

  const [discoveryExit, usageProbe] = yield* Effect.all(
    [
      discoverOmpViaRpc(ompSettings, probeEnvironment, resolvedLaunchArgs.args, cwd).pipe(
        Effect.timeoutOption(
          resolveProviderProbeTimeoutMs("omp", OMP_RPC_DISCOVERY_TIMEOUT_MS, resolvedEnvironment),
        ),
        Effect.exit,
      ),
      probeOmpUsageLimitsWithAccess(usageAccess, ompSettings, probeEnvironment, cwd),
    ],
    { concurrency: "unbounded" },
  );

  const usageLimits = usageProbe?.usageLimits;
  const usageAuth = usageProbe && "auth" in usageProbe ? usageProbe.auth : undefined;

  if (Exit.isFailure(discoveryExit)) {
    const failure = Cause.findErrorOption(discoveryExit.cause);
    yield* Effect.logWarning("OMP RPC discovery failed.", {
      errorTag: causeErrorTag(discoveryExit.cause),
      ...(Option.isSome(failure) && OMP_LOGGED_RPC_OPERATIONS.has(failure.value.operation)
        ? { operation: failure.value.operation }
        : {}),
    });
    return {
      ...buildServerProvider({
        presentation: OMP_PRESENTATION,
        enabled: ompSettings.enabled,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version,
          status: "ready",
          auth: { status: "unknown", ...usageAuth },
          message:
            "OMP is available, but T3 Code could not refresh its models and commands. The live session will retry startup.",
        },
      }),
      ...(usageLimits === undefined ? {} : { usageLimits }),
    };
  }

  if (Option.isNone(discoveryExit.value)) {
    return {
      ...buildServerProvider({
        presentation: OMP_PRESENTATION,
        enabled: ompSettings.enabled,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version,
          status: "ready",
          auth: { status: "unknown", ...usageAuth },
          message:
            "OMP is available, but model and command discovery timed out. The live session will retry startup.",
        },
      }),
      ...(usageLimits === undefined ? {} : { usageLimits }),
    };
  }

  const discovery = discoveryExit.value.value;
  const models = ompModelsFromSettings(
    ompSettings.customModels,
    discovery.models,
    discovery.defaultModelCapabilities,
  );
  const message = !discovery.authenticated
    ? "OMP has no usable models. Run `omp login` in a terminal or configure provider credentials."
    : undefined;
  return {
    ...buildServerProvider({
      presentation: OMP_PRESENTATION,
      enabled: ompSettings.enabled,
      checkedAt,
      models,
      slashCommands: discovery.slashCommands,
      skills: discovery.skills,
      probe: {
        installed: true,
        version,
        status: discovery.authenticated ? "ready" : "warning",
        auth: {
          status: discovery.authenticated ? "authenticated" : "unauthenticated",
          type: "omp",
          ...usageAuth,
        },
        ...(message === undefined ? {} : { message }),
      },
    }),
    ...(usageLimits === undefined ? {} : { usageLimits }),
  };
});

export const enrichOmpSnapshot = (input: {
  readonly snapshot: ServerProvider;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly enableProviderUpdateChecks?: boolean;
  readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
}): Effect.Effect<
  void,
  never,
  HttpClient.HttpClient | ProviderLatestVersions.ProviderLatestVersions
> => {
  const { snapshot, publishSnapshot } = input;
  return enrichProviderSnapshotWithVersionAdvisory(snapshot, input.maintenanceCapabilities, {
    enableProviderUpdateChecks: input.enableProviderUpdateChecks,
  }).pipe(
    Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
    Effect.catchCause((cause) =>
      Effect.logWarning("OMP version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};
