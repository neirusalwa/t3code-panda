import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { VibeSettings } from "../settings.ts";

// `"vibe"` is added to `UsageProviderKind` in `@t3tools/contracts/usage` during server registration.
export const VIBE_USAGE_PROVIDER = "vibe" as UsageProviderKind;

const VibeUsageSnapshot = Schema.Struct({
  input_tokens: Schema.optional(Schema.Unknown),
  output_tokens: Schema.optional(Schema.Unknown),
  total_tokens: Schema.optional(Schema.Unknown),
  cached_input_tokens: Schema.optional(Schema.Unknown),
});

const VibeLegacyStats = Schema.Struct({
  session_prompt_tokens: Schema.optional(Schema.Unknown),
  session_completion_tokens: Schema.optional(Schema.Unknown),
  session_cached_tokens: Schema.optional(Schema.Unknown),
  session_cost: Schema.optional(Schema.Unknown),
});

const VibeSessionConfig = Schema.Struct({
  active_model: Schema.optional(Schema.NullOr(Schema.String)),
  model_name: Schema.optional(Schema.NullOr(Schema.String)),
});

const VibeSessionMeta = Schema.Struct({
  session_id: Schema.NonEmptyString,
  start_time: Schema.optional(Schema.NullOr(Schema.String)),
  end_time: Schema.optional(Schema.NullOr(Schema.String)),
  config: Schema.optional(Schema.NullOr(VibeSessionConfig)),
  token_usage: Schema.optional(Schema.NullOr(VibeUsageSnapshot)),
  stats: Schema.optional(Schema.NullOr(VibeLegacyStats)),
});
const decodeVibeSessionMeta = Schema.decodeUnknownOption(VibeSessionMeta);
const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function nonEmptyTrimmed(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Parses a Vibe session `meta.json` object (`token_usage` in Vibe 3.x or legacy
 * `stats` in Vibe 2.x) into a normalized T3 `UsageRecord`.
 */
export function parseVibeSessionMeta(
  raw: unknown,
  fallbackTimestampMs?: number,
): readonly UsageRecord[] {
  const decoded = decodeVibeSessionMeta(raw);
  if (Option.isNone(decoded)) return [];
  const meta = decoded.value;
  const timestampMs =
    parseTimestampMs(meta.end_time) ??
    parseTimestampMs(meta.start_time) ??
    (fallbackTimestampMs !== undefined && Number.isFinite(fallbackTimestampMs)
      ? Math.trunc(fallbackTimestampMs)
      : null);
  if (timestampMs === null) return [];

  let input = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let reportedCostUsd: number | null = null;

  if (meta.token_usage != null) {
    input = tokenCount(meta.token_usage.input_tokens);
    cachedInputTokens = Math.min(input, tokenCount(meta.token_usage.cached_input_tokens));
    outputTokens = tokenCount(meta.token_usage.output_tokens);
  } else if (meta.stats != null) {
    input = tokenCount(meta.stats.session_prompt_tokens);
    cachedInputTokens = Math.min(input, tokenCount(meta.stats.session_cached_tokens));
    outputTokens = tokenCount(meta.stats.session_completion_tokens);
    const cost = meta.stats.session_cost;
    if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) {
      reportedCostUsd = cost;
    }
  } else {
    return [];
  }

  const totals = {
    uncachedInputTokens: input - cachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens: 0,
    outputTokens,
    reasoningTokens: 0,
  };
  if (totalTokens(totals) === 0 && reportedCostUsd === null) return [];

  const model =
    nonEmptyTrimmed(meta.config?.model_name) ??
    nonEmptyTrimmed(meta.config?.active_model) ??
    "vibe-default";

  return [
    {
      provider: VIBE_USAGE_PROVIDER,
      timestampMs,
      model,
      sessionId: meta.session_id,
      totals,
      reportedCostUsd,
      speed: "standard",
      dedupeKey: JSON.stringify(["vibe", meta.session_id]),
    },
  ];
}

/** Resolves Vibe's home directory (`VIBE_HOME`, else `<home>/.vibe`). */
export function resolveVibeHome(
  environment: NodeJS.ProcessEnv,
  hostHome: string,
  platform: NodeJS.Platform,
  path: Path.Path,
): string {
  const effectiveHome =
    (platform === "win32" ? environment.USERPROFILE : environment.HOME) || hostHome;
  const configured = environment.VIBE_HOME?.trim();
  return configured
    ? path.resolve(expandHomePath(configured, effectiveHome))
    : path.join(effectiveHome, ".vibe");
}

export function resolveVibeSessionLogsDir(
  environment: NodeJS.ProcessEnv,
  hostHome: string,
  platform: NodeJS.Platform,
  path: Path.Path,
): string {
  return path.join(resolveVibeHome(environment, hostHome, platform, path), "logs", "session");
}

const SKIPPED_SESSION_SUBDIRS = new Set(["plugins"]);
const MAX_SCAN_DEPTH = 3;

const collectMetaFiles = Effect.fn("vibeUsageReader.collectMetaFiles")(function* (
  rootDir: string,
): Effect.fn.Return<
  { readonly paths: ReadonlyArray<string>; readonly missing: boolean; readonly error: boolean },
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = yield* fs.exists(rootDir).pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return { paths: [], missing: true, error: false };
  }

  const paths: Array<string> = [];
  let hadError = false;
  const queue: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: rootDir, depth: 0 },
  ];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    const entries = yield* fs.readDirectory(current.dir).pipe(Effect.option);
    if (Option.isNone(entries)) {
      hadError = true;
      continue;
    }
    for (const name of entries.value) {
      if (current.depth === 0 && SKIPPED_SESSION_SUBDIRS.has(name)) continue;
      const fullPath = path.join(current.dir, name);
      if (name === "meta.json") {
        paths.push(fullPath);
        continue;
      }
      if (current.depth >= MAX_SCAN_DEPTH) continue;
      const stat = yield* fs.stat(fullPath).pipe(Effect.option);
      if (Option.isSome(stat) && stat.value.type === "Directory") {
        queue.push({ dir: fullPath, depth: current.depth + 1 });
      }
    }
  }

  return { paths, missing: false, error: hadError };
});

export type VibeUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const vibeUsageReader: ProviderUsageReader<VibeSettings, VibeUsageReaderEnv> = {
  kind: "scan",
  provider: VIBE_USAGE_PROVIDER,
  scan: Effect.fn("vibeUsageReader.scan")(function* ({
    instances,
    windowStartMs,
    retentionCutoffMs,
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hostHome = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;

    const dirs = new Set<string>();
    for (const instance of instances) {
      dirs.add(resolveVibeSessionLogsDir(instance.environment, hostHome, platform, path));
    }
    if (dirs.size === 0) {
      dirs.add(resolveVibeSessionLogsDir({}, hostHome, platform, path));
    }

    const cutoffMs = Math.max(windowStartMs, retentionCutoffMs);

    return yield* Effect.forEach(
      [...dirs],
      Effect.fnUntraced(function* (dir) {
        const discovered = yield* collectMetaFiles(dir);
        if (discovered.missing) {
          return { dir, files: null, status: "missing" as const };
        }
        let hadError = discovered.error;
        const files: Array<{ readonly path: string; readonly records: readonly UsageRecord[] }> =
          [];
        for (const metaPath of discovered.paths) {
          const content = yield* fs.readFileString(metaPath).pipe(Effect.option);
          if (Option.isNone(content)) {
            hadError = true;
            continue;
          }
          const parsed = decodeJsonUnknown(content.value);
          if (Option.isNone(parsed)) {
            hadError = true;
            continue;
          }
          const stat = yield* fs.stat(metaPath).pipe(Effect.option);
          const fallbackMtimeMs =
            Option.isSome(stat) && Option.isSome(stat.value.mtime)
              ? stat.value.mtime.value.getTime()
              : undefined;
          const records = parseVibeSessionMeta(parsed.value, fallbackMtimeMs).filter(
            (record) => record.timestampMs >= cutoffMs,
          );
          if (records.length > 0) {
            files.push({ path: metaPath, records });
          }
        }
        return {
          dir,
          files,
          status: hadError ? ("partial" as const) : ("ok" as const),
          ...(hadError ? { message: "Some Mistral Vibe session logs could not be read." } : {}),
        };
      }),
      { concurrency: "unbounded" },
    );
  }),
};
