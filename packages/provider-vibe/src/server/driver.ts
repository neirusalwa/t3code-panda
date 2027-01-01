import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { VibeSettings } from "../settings.ts";
import type { VibeAdapterDriverEnv } from "./adapter.ts";
import { VibeProviderCapabilities } from "./capabilities.ts";
import { buildInitialVibeProviderSnapshot, checkVibeProviderStatus } from "./status.ts";
import { vibeUsageReader, type VibeUsageReaderEnv } from "./usage.ts";

const DRIVER_KIND = ProviderDriverKind.make("vibe");
const decodeVibeSettings = Schema.decodeSync(VibeSettings);

// Vibe can be installed via uv, pipx, Homebrew, or a native bundle, so T3 leaves updates manual.
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
});

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Mistral Vibe does not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
})();

export type VibeDriverEnv =
  | VibeAdapterDriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | ProviderHost.ProviderHost;

export type { VibeUsageReaderEnv };

export const VibeDriver: ProviderDriver<VibeSettings, VibeDriverEnv, VibeUsageReaderEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Vibe",
    supportsMultipleInstances: true,
  },
  configSchema: VibeSettings,
  defaultConfig: (): VibeSettings => decodeVibeSettings({}),
  usage: vibeUsageReader,
  create: Effect.fn("VibeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const hostHome = yield* HostProcess.HomeDirectory;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, hostHome),
      appServerBinaryPath: expandHomePath(config.appServerBinaryPath, hostHome),
    } satisfies VibeSettings;

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<VibeSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialVibeProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: checkVibeProviderStatus(effectiveConfig, processEnv).pipe(
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Mistral Vibe snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(VibeProviderCapabilities),
      planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeVibeAdapterDriver }) =>
        makeVibeAdapterDriver((update) => snapshot.applyUsageLimits(update)).create({
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config: effectiveConfig,
        }),
    });

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
