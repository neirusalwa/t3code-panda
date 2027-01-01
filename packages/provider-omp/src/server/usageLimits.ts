import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
  withUsageAccess,
} from "@t3tools/provider-core/server/usageLimits";
import {
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { OmpSettings } from "../settings.ts";
import {
  ompProfileArgs,
  ompProfileEnvironment,
  resolveOmpProfile,
  stripAmbientOmpCredentials,
} from "./launch.ts";

const OMP_USAGE_TIMEOUT_MS = 12_000;

const OmpUsageScopeSchema = Schema.Struct({
  provider: Schema.optional(Schema.String),
  windowId: Schema.optional(Schema.String),
  tier: Schema.optional(Schema.String),
  shared: Schema.optional(Schema.Boolean),
});

const OmpUsageWindowSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  durationMs: Schema.optional(Schema.Number),
  resetsAt: Schema.optional(Schema.Number),
});

const OmpUsageAmountSchema = Schema.Struct({
  used: Schema.optional(Schema.Number),
  limit: Schema.optional(Schema.Number),
  remaining: Schema.optional(Schema.Number),
  usedFraction: Schema.optional(Schema.Number),
  remainingFraction: Schema.optional(Schema.Number),
  unit: Schema.optional(Schema.String),
});

const OmpUsageLimitSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.optional(Schema.String),
  scope: Schema.optional(OmpUsageScopeSchema),
  window: Schema.optional(OmpUsageWindowSchema),
  amount: Schema.optional(OmpUsageAmountSchema),
  status: Schema.optional(Schema.String),
});

const OmpUsageResetCreditsSchema = Schema.Struct({
  availableCount: Schema.optional(Schema.Number),
  redeemableCount: Schema.optional(Schema.Number),
});

const OmpUsageMetadataSchema = Schema.Struct({
  accountId: Schema.optional(Schema.String),
  email: Schema.optional(Schema.String),
  workspaceId: Schema.optional(Schema.String),
  subscriptionPlan: Schema.optional(Schema.String),
  planStatus: Schema.optional(Schema.String),
});

const OmpUsageReportSchema = Schema.Struct({
  provider: Schema.String,
  fetchedAt: Schema.optional(Schema.Number),
  limits: Schema.Array(OmpUsageLimitSchema),
  resetCredits: Schema.optional(OmpUsageResetCreditsSchema),
  metadata: Schema.optional(OmpUsageMetadataSchema),
});

export const OmpUsageJsonSchema = Schema.Struct({
  generatedAt: Schema.optional(Schema.Number),
  reports: Schema.Array(OmpUsageReportSchema),
});
export type OmpUsageJson = typeof OmpUsageJsonSchema.Type;

const decodeOmpUsageJsonString = Schema.decodeUnknownOption(
  Schema.fromJsonString(OmpUsageJsonSchema),
);
const decodeOmpUsageJsonValue = Schema.decodeUnknownOption(OmpUsageJsonSchema);

export interface OmpParsedUsageLimits {
  readonly usageLimits: ServerProviderUsageLimits;
  readonly auth?: {
    readonly email?: string | undefined;
    readonly workspaceId?: string | undefined;
    readonly label?: string | undefined;
  };
}

function resolveWindowKind(
  windowId: string | undefined,
  durationMs: number | undefined,
): ServerProviderUsageWindow["kind"] {
  const normalized = windowId?.trim().toLowerCase();
  if (normalized === "5h") return "session";
  if (normalized === "7d") return "weekly";
  if (normalized === "30d") return "monthly";
  if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0) {
    const hours = durationMs / 3_600_000;
    if (hours <= 12) return "session";
    if (hours >= 24 * 5 && hours <= 24 * 10) return "weekly";
    if (hours >= 24 * 27 && hours <= 24 * 32) return "monthly";
  }
  return "other";
}

function resolveUsedPercent(
  amount: typeof OmpUsageAmountSchema.Type | undefined,
): number | undefined {
  if (amount === undefined) return undefined;
  let raw: number | undefined;
  if (amount.usedFraction !== undefined && Number.isFinite(amount.usedFraction)) {
    raw = amount.usedFraction * 100;
  } else if (
    amount.unit === "percent" &&
    amount.used !== undefined &&
    Number.isFinite(amount.used)
  ) {
    raw = amount.used;
  } else if (
    amount.used !== undefined &&
    amount.limit !== undefined &&
    Number.isFinite(amount.used) &&
    Number.isFinite(amount.limit) &&
    amount.limit > 0
  ) {
    raw = (amount.used / amount.limit) * 100;
  }
  if (raw === undefined) return undefined;
  return clampPercent(Math.round(raw * 100) / 100);
}

function buildWindowLabel(input: {
  readonly provider: string;
  readonly multiProvider: boolean;
  readonly limitLabel: string | undefined;
  readonly windowLabel: string | undefined;
  readonly tier: string | undefined;
  readonly duplicateBaseLabel: boolean;
}): string {
  const base = input.limitLabel?.trim() || input.windowLabel?.trim() || input.provider;
  const parts: string[] = [];
  if (input.multiProvider && !base.toLowerCase().includes(input.provider.toLowerCase())) {
    parts.push(input.provider);
  }
  parts.push(base);
  if (input.tier && !base.toLowerCase().includes(input.tier.toLowerCase())) {
    parts.push(input.tier);
  }
  if (
    input.windowLabel?.trim() &&
    (input.duplicateBaseLabel || base.toLowerCase() !== input.windowLabel.trim().toLowerCase()) &&
    !base.toLowerCase().includes(input.windowLabel.trim().toLowerCase())
  ) {
    parts.push(input.windowLabel.trim());
  }
  return parts.join(" · ");
}

function isoFromEpochMs(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  return DateTime.formatIso(DateTime.makeUnsafe(value));
}

function reportAccountIdentity(
  metadata: typeof OmpUsageMetadataSchema.Type | undefined,
): string | undefined {
  const workspaceId = metadata?.workspaceId?.trim();
  const accountId = metadata?.accountId?.trim();
  const email = metadata?.email?.trim().toLowerCase();
  const parts = [workspaceId, accountId, email].filter(
    (part): part is string => part !== undefined && part.length > 0,
  );
  return parts.length > 0 ? parts.join("/") : undefined;
}

function scopedWindowId(input: {
  readonly provider: string;
  readonly accountIdentity: string | undefined;
  readonly limitId: string;
}): string {
  const { provider, accountIdentity, limitId } = input;
  const normalizedLimitId =
    provider.length > 0 && limitId.startsWith(`${provider}:`)
      ? limitId.slice(provider.length + 1)
      : limitId;
  return [provider, accountIdentity, normalizedLimitId]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join(":");
}

/**
 * Pure parser converting `omp usage --json` output into T3 `ServerProviderUsageLimits`
 * so Stencil and any other subscription provider authenticated in the profile render quota bars.
 */
export function parseOmpUsageJson(
  input: string | unknown,
  fallbackCheckedAt: string,
): OmpParsedUsageLimits | undefined {
  const decoded =
    typeof input === "string" ? decodeOmpUsageJsonString(input) : decodeOmpUsageJsonValue(input);
  if (Option.isNone(decoded)) return undefined;
  const payload = decoded.value;
  const checkedAt = isoFromEpochMs(payload.generatedAt) ?? fallbackCheckedAt;
  const distinctProviders = new Set(
    payload.reports
      .map((report) => report.provider.trim())
      .filter((provider) => provider.length > 0),
  );
  const multiProvider = distinctProviders.size > 1;

  const windows: Array<ServerProviderUsageWindow> = [];
  const seenWindowIds = new Set<string>();
  let totalResetCredits = 0;

  for (const report of payload.reports) {
    const provider = report.provider.trim();
    const accountIdentity = reportAccountIdentity(report.metadata);
    if (
      report.resetCredits?.availableCount !== undefined &&
      Number.isFinite(report.resetCredits.availableCount) &&
      report.resetCredits.availableCount > 0
    ) {
      totalResetCredits += Math.trunc(report.resetCredits.availableCount);
    }

    const labelCounts = new Map<string, number>();
    for (const limit of report.limits) {
      const key = (limit.label?.trim() ?? "").toLowerCase();
      if (key.length > 0) {
        labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
      }
    }

    for (const limit of report.limits) {
      const rawId = limit.id.trim();
      if (rawId.length === 0) continue;
      const limitProvider = limit.scope?.provider?.trim() || provider;
      const id = scopedWindowId({ provider: limitProvider, accountIdentity, limitId: rawId });
      if (id.length === 0 || seenWindowIds.has(id)) continue;
      const usedPercent = resolveUsedPercent(limit.amount);
      if (usedPercent === undefined) continue;
      seenWindowIds.add(id);

      const windowId = limit.scope?.windowId ?? limit.window?.id;
      const durationMs = limit.window?.durationMs;
      const kind = resolveWindowKind(windowId, durationMs);
      const resetsAt = isoFromEpochMs(limit.window?.resetsAt);
      const windowDurationMins =
        durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0
          ? Math.max(0, Math.round(durationMs / 60_000))
          : undefined;
      const labelKey = (limit.label?.trim() ?? "").toLowerCase();
      const label = buildWindowLabel({
        provider: limitProvider,
        multiProvider,
        limitLabel: limit.label,
        windowLabel: limit.window?.label,
        tier: limit.scope?.tier?.trim() || undefined,
        duplicateBaseLabel: labelKey.length > 0 && (labelCounts.get(labelKey) ?? 0) > 1,
      });

      windows.push({
        id,
        kind,
        label,
        ...(limitProvider.length > 0 ? { providerIds: [limitProvider] } : {}),
        usedPercent,
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
      });
    }
  }

  if (windows.length === 0) return undefined;

  const baseLimits = makeUsageLimits({ checkedAt, windows });
  const usageLimits: ServerProviderUsageLimits =
    totalResetCredits > 0
      ? { ...baseLimits, resetCredits: { availableCount: totalResetCredits } }
      : baseLimits;

  const singleMetadata = payload.reports.length === 1 ? payload.reports[0]?.metadata : undefined;
  const email = singleMetadata?.email?.trim() || undefined;
  const workspaceId = singleMetadata?.workspaceId?.trim() || undefined;
  const label = singleMetadata?.subscriptionPlan?.trim() || undefined;
  const auth =
    email !== undefined || workspaceId !== undefined || label !== undefined
      ? {
          ...(email === undefined ? {} : { email }),
          ...(workspaceId === undefined ? {} : { workspaceId }),
          ...(label === undefined ? {} : { label }),
        }
      : undefined;

  return { usageLimits, ...(auth === undefined ? {} : { auth }) };
}

/**
 * Passively probes subscription quota bars via `omp [--profile <p>] usage --json`.
 * Never launches an LLM session or modifies auth state.
 */
export const probeOmpUsageLimits = Effect.fn("probeOmpUsageLimits")(function* (
  settings: Pick<OmpSettings, "binaryPath" | "profile">,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
): Effect.fn.Return<
  OmpParsedUsageLimits | { readonly usageLimits: ServerProviderUsageLimits } | undefined,
  never,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const resolvedEnvironment =
    environment ?? stripAmbientOmpCredentials(yield* HostProcess.Environment);
  const probeEnv = ompProfileEnvironment(
    settings.profile,
    providerProbeEnvironment(resolvedEnvironment),
  );
  const profile = resolveOmpProfile(settings.profile, resolvedEnvironment);
  const command = settings.binaryPath || "omp";
  const args = [...ompProfileArgs(profile), "usage", "--json"];
  const timeoutMs = resolveProviderProbeTimeoutMs("omp", OMP_USAGE_TIMEOUT_MS, resolvedEnvironment);

  const outputResult = yield* resolveSpawnCommand(command, args, { env: probeEnv }).pipe(
    Effect.flatMap((spawnCommand) =>
      spawnAndCollect(
        command,
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          env: probeEnv,
          extendEnv: false,
          shell: spawnCommand.shell,
          ...(cwd === undefined ? {} : { cwd }),
        }),
      ),
    ),
    Effect.timeoutOption(timeoutMs),
    Effect.result,
  );

  if (Result.isFailure(outputResult) || Option.isNone(outputResult.success)) {
    return {
      usageLimits: makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Failed to read OMP usage limits.",
      }),
    };
  }

  const output = outputResult.success.value;
  if (output.code !== 0) {
    return {
      usageLimits: makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "OMP usage command exited with a non-zero status.",
      }),
    };
  }

  const parsed = parseOmpUsageJson(output.stdout, checkedAt);
  return parsed;
});

export const probeOmpUsageLimitsWithAccess = (
  usageAccess: Effect.Effect<boolean>,
  settings: Pick<OmpSettings, "binaryPath" | "profile">,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
): Effect.Effect<
  OmpParsedUsageLimits | { readonly usageLimits: ServerProviderUsageLimits } | undefined,
  never,
  ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.flatMap(usageAccess, (allowed) =>
    allowed
      ? probeOmpUsageLimits(settings, environment, cwd)
      : withUsageAccess(Effect.succeed(false), Effect.never).pipe(
          Effect.map((usageLimits) => ({ usageLimits })),
        ),
  );
