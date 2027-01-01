import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { readCustomModelEntries } from "@t3tools/shared/model";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";

import type { VibeSettings } from "../settings.ts";
import { VibeProviderCapabilities } from "./capabilities.ts";
import {
  extractVibeSubagentUpdate,
  refreshVibeAccountUsageLimits,
  registerVibeAcpExtensions,
  vibePromptFailure,
  vibeRuntimeModeForSessionMode,
  vibeSessionModeForPolicy,
} from "./vibeAcp.ts";

export const VIBE_PROVIDER = ProviderDriverKind.make("vibe");

export interface VibeAdapterOptions {
  readonly instanceId: Parameters<typeof makeAcpAdapter>[0]["instanceId"];
  readonly settings: VibeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapter>[0]["nativeLogging"];
  readonly onUsageLimits?: ManagedServerProvider["applyUsageLimits"];
  readonly makeRuntime?: (
    input: AcpAdapterRuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly testHooks?: Parameters<typeof makeAcpAdapter>[0]["testHooks"];
}

function makeDefaultVibeAcpRuntime(
  settings: VibeSettings,
  environment: NodeJS.ProcessEnv,
  input: AcpAdapterRuntimeInput,
): Effect.Effect<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const { runtimePolicy: _runtimePolicy, processEnvironment, ...runtimeInput } = input;
  const args = tokenizeCliArgs(settings.launchArgs);
  const customModels = readCustomModelEntries(settings.customModels).map((entry) => entry.slug);
  return Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeInput,
      spawn: {
        command: settings.binaryPath || "vibe-acp",
        args,
        cwd: input.cwd,
        env:
          processEnvironment === undefined
            ? environment
            : { ...environment, ...processEnvironment },
      },
      customModels,
    }),
  ).pipe(
    Effect.flatMap((context) =>
      Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context)),
    ),
  );
}

/**
 * Wraps the ACP runtime to refresh Vibe's `_account/read` usage limits when a
 * session opens and after each prompt settles. Skipped when `onUsageLimits` is
 * omitted so contract and replay tests see no extra RPC traffic.
 */
const withVibeAccountUsageRefresh = Effect.fn("VibeAdapter.withVibeAccountUsageRefresh")(function* (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  onUsageLimits: ManagedServerProvider["applyUsageLimits"],
) {
  const scope = yield* Effect.scope;
  const activeSessionId = yield* Ref.make<string | undefined>(undefined);

  const scheduleRefresh = (sessionId: string) =>
    refreshVibeAccountUsageLimits({ runtime, sessionId, onUsageLimits }).pipe(
      Effect.ignore({ log: true }),
      Effect.forkIn(scope),
      Effect.asVoid,
    );

  const trackActivation = <E, R>(
    effect: Effect.Effect<AcpSessionRuntime.AcpSessionRuntimeStartResult, E, R>,
  ): Effect.Effect<AcpSessionRuntime.AcpSessionRuntimeStartResult, E, R> =>
    effect.pipe(
      Effect.tap((started) =>
        Ref.set(activeSessionId, started.sessionId).pipe(
          Effect.andThen(scheduleRefresh(started.sessionId)),
        ),
      ),
    );

  return {
    ...runtime,
    start: () => trackActivation(runtime.start()),
    newSession: (activation) => trackActivation(runtime.newSession(activation)),
    loadSession: (sessionId, activation) =>
      trackActivation(runtime.loadSession(sessionId, activation)),
    resumeSession: (sessionId, activation) =>
      trackActivation(runtime.resumeSession(sessionId, activation)),
    forkSession: (sessionId, activation, meta) =>
      trackActivation(runtime.forkSession(sessionId, activation, meta)),
    prompt: (payload, promptOptions) =>
      runtime
        .prompt(payload, promptOptions)
        .pipe(
          Effect.tap(() =>
            Ref.get(activeSessionId).pipe(
              Effect.flatMap((sessionId) =>
                sessionId === undefined ? Effect.void : scheduleRefresh(sessionId),
              ),
            ),
          ),
        ),
  } satisfies AcpSessionRuntime.AcpSessionRuntime["Service"];
});

function makeVibeAcpAdapterFlavor(options: VibeAdapterOptions): AcpAdapterFlavor {
  const baseMakeRuntime =
    options.makeRuntime ??
    ((input: AcpAdapterRuntimeInput) =>
      makeDefaultVibeAcpRuntime(options.settings, options.environment, input));
  const { onUsageLimits } = options;
  const makeRuntime =
    onUsageLimits === undefined
      ? baseMakeRuntime
      : (input: AcpAdapterRuntimeInput) =>
          baseMakeRuntime(input).pipe(
            Effect.flatMap((runtime) => withVibeAccountUsageRefresh(runtime, onUsageLimits)),
          );
  const customModels = readCustomModelEntries(options.settings.customModels).map(
    (entry) => entry.slug,
  );
  return {
    driver: VIBE_PROVIDER,
    runtimeHarness: "Mistral Vibe",
    capabilities: VibeProviderCapabilities,
    mcpOverHttp: true,
    preferResumeSession: true,
    customModels,
    makeRuntime,
    registerExtensions: registerVibeAcpExtensions,
    promptFailure: vibePromptFailure,
    extractSubagentUpdate: extractVibeSubagentUpdate,
    sessionModeForPolicy: vibeSessionModeForPolicy,
    runtimeModeForSessionMode: vibeRuntimeModeForSessionMode,
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
}

export const makeVibeAdapter = Effect.fn("makeVibeAdapter")(function* (
  options: VibeAdapterOptions,
) {
  return yield* makeAcpAdapter({
    instanceId: options.instanceId,
    flavor: makeVibeAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    environment: options.environment,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

export type VibeAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const makeVibeAdapterDriver = (
  onUsageLimits?: ManagedServerProvider["applyUsageLimits"],
): ProviderAdapterDriver<VibeSettings, VibeAdapterDriverEnv> => ({
  create: Effect.fn("VibeAdapterDriver.create")(
    function* (input: ProviderAdapterDriverCreateInput<VibeSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeVibeAdapter({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        ...(onUsageLimits === undefined ? {} : { onUsageLimits }),
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: VIBE_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: VIBE_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create Mistral Vibe ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});

export const VibeAdapterDriver: ProviderAdapterDriver<VibeSettings, VibeAdapterDriverEnv> =
  makeVibeAdapterDriver();
