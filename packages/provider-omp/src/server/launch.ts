import { trimUnescapedCliArgEdges } from "@t3tools/contracts/baseSchemas";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { OmpSettings } from "../settings.ts";

const RESERVED_OMP_LAUNCH_ARGUMENTS = new Set([
  "--approval-mode",
  "--auto-approve",
  "--continue",
  "-c",
  "--export",
  "--fork",
  "--help",
  "-h",
  "--mode",
  "--no-session",
  "--no-title",
  "--plan",
  "--preset",
  "--print",
  "-p",
  "--profile",
  "--restore",
  "--resume",
  "-r",
  "--session",
  "--session-id",
  "--slow",
  "--smol",
  "--version",
  "-v",
  "--yolo",
]);

export const OMP_ARGUMENTS_WITH_VALUES = new Set([
  "--add-dir",
  "--agent-name",
  "--api-key",
  "--append-system-prompt",
  "--config",
  "--cwd",
  "--extension",
  "-e",
  "--hook",
  "--max-cost",
  "--max-time",
  "--model",
  "--models",
  "--only-mcp",
  "--plugin-dir",
  "--provider",
  "--provider-session-id",
  "--prompt-cache-key",
  "--service-tier",
  "--session-dir",
  "--skill",
  "--skills",
  "--system-prompt",
  "--system-prompt-template",
  "--thinking",
  "--tools",
  "--trusted-extension",
  "--warn-cost",
]);

const OMP_ARGUMENTS_WITHOUT_VALUES = new Set([
  "--advisor",
  "--allow-home",
  "--external-thinking",
  "--hide-thinking",
  "--no-context-files",
  "--no-extensions",
  "--no-judge",
  "--no-lsp",
  "--no-prewalk",
  "--no-pty",
  "--no-rules",
  "--no-skills",
  "--no-spotlight",
  "--no-tools",
  "--no-ui",
  "--offline",
  "--prewalk",
  "--untrusted-project",
]);

export type OmpLaunchArgsResolution =
  | { readonly ok: true; readonly args: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string };

function reservedOmpArgument(arg: string): string | undefined {
  for (const reserved of RESERVED_OMP_LAUNCH_ARGUMENTS) {
    if (arg === reserved || (reserved.startsWith("--") && arg.startsWith(`${reserved}=`))) {
      return reserved;
    }
  }
  return undefined;
}

function normalizeOmpEqualsArguments(args: ReadonlyArray<string>): ReadonlyArray<string> {
  return args.flatMap((arg) => {
    const equalsIndex = arg.indexOf("=");
    if (equalsIndex <= 0) return [arg];
    const option = arg.slice(0, equalsIndex);
    return OMP_ARGUMENTS_WITH_VALUES.has(option) ? [option, arg.slice(equalsIndex + 1)] : [arg];
  });
}

export function resolveOmpLaunchArgs(launchArgs: string): OmpLaunchArgsResolution {
  const args = normalizeOmpEqualsArguments(tokenizeCliArgs(trimUnescapedCliArgEdges(launchArgs)));
  let hasProvider = false;
  let hasModel = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    const reserved = reservedOmpArgument(arg);
    if (reserved !== undefined) {
      return {
        ok: false,
        message: `OMP launch argument '${reserved}' is controlled by T3 Code and cannot be overridden.`,
      };
    }
    if (arg === "--") {
      return {
        ok: false,
        message: "OMP launch arguments cannot include positional prompts.",
      };
    }
    if (OMP_ARGUMENTS_WITH_VALUES.has(arg)) {
      const value = args[index + 1];
      if (value === undefined) {
        return { ok: false, message: `OMP launch argument '${arg}' requires a value.` };
      }
      if (arg === "--provider") hasProvider = true;
      if (arg === "--model") hasModel = true;
      index += 1;
      continue;
    }
    if (OMP_ARGUMENTS_WITHOUT_VALUES.has(arg) || (arg.startsWith("--") && arg.includes("="))) {
      continue;
    }
    if (arg.startsWith("--")) {
      if (
        args[index + 1] !== undefined &&
        !args[index + 1]!.startsWith("-") &&
        !args[index + 1]!.startsWith("@")
      ) {
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, message: `OMP launch argument '${arg}' is not supported by T3 Code.` };
    }
    return {
      ok: false,
      message: `OMP launch arguments cannot include positional prompt '${arg}'.`,
    };
  }
  if (hasProvider && !hasModel) {
    return { ok: false, message: "OMP launch argument '--provider' requires '--model'." };
  }
  return { ok: true, args };
}

/** Matches OMP's profile resolution: explicit setting, then OMP_PROFILE, then legacy PI_PROFILE. */
export function resolveOmpProfile(
  configuredProfile: string | undefined,
  environment: NodeJS.ProcessEnv,
): string | undefined {
  const raw =
    configuredProfile !== undefined && configuredProfile.trim().length > 0
      ? configuredProfile
      : environment.OMP_PROFILE !== undefined
        ? environment.OMP_PROFILE
        : environment.PI_PROFILE;
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.toLowerCase() === "default") return undefined;
  return trimmed;
}

export function ompApprovalModeForRuntimeMode(
  runtimeMode: RuntimeMode,
): "always-ask" | "write" | "yolo" {
  switch (runtimeMode) {
    case "full-access":
      return "yolo";
    case "auto-accept-edits":
      return "write";
    case "approval-required":
    case "auto":
      return "always-ask";
  }
}

function withoutToolSelectionArgs(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const filtered: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--tools" || arg === "--only-mcp" || arg === "--plugin-dir") {
      index += 1;
      continue;
    }
    if (
      arg === "--no-tools" ||
      arg.startsWith("--tools=") ||
      arg.startsWith("--only-mcp=") ||
      arg.startsWith("--plugin-dir=")
    ) {
      continue;
    }
    filtered.push(arg);
  }
  return filtered;
}

export function ompProfileArgs(profile: string | undefined): ReadonlyArray<string> {
  return profile === undefined ? [] : [`--profile=${profile}`];
}

export function buildOmpRpcLaunch(input: {
  readonly settings: Pick<
    OmpSettings,
    "profile" | "modelPreset" | "smolModel" | "slowModel" | "planModel"
  >;
  readonly launchArgs: ReadonlyArray<string>;
  readonly environment: NodeJS.ProcessEnv;
  readonly mcpPluginDir?: string | undefined;
  readonly sessionPath?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly extraRoots?: ReadonlyArray<string> | undefined;
  readonly ephemeral?: boolean;
  readonly disableTools?: boolean;
  readonly runtimeMode?: RuntimeMode | undefined;
}): {
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
} {
  const profile = resolveOmpProfile(input.settings.profile, input.environment);
  const preset = input.settings.modelPreset.trim();
  const smol = input.settings.smolModel.trim();
  const slow = input.settings.slowModel.trim();
  const plan = input.settings.planModel.trim();
  const baseLaunchArgs =
    input.disableTools === true ? withoutToolSelectionArgs(input.launchArgs) : input.launchArgs;

  const args: string[] = ["--mode", "rpc-ui", "--no-title"];
  if (profile !== undefined) args.push(`--profile=${profile}`);
  if (preset.length > 0) args.push(`--preset=${preset}`);
  if (smol.length > 0) args.push(`--smol=${smol}`);
  if (slow.length > 0) args.push(`--slow=${slow}`);
  if (plan.length > 0) args.push(`--plan=${plan}`);

  if (input.ephemeral === true) {
    args.push("--no-session");
  } else if (input.sessionPath !== undefined) {
    args.push(`--session=${input.sessionPath}`);
  } else if (input.sessionId !== undefined) {
    args.push(`--session-id=${input.sessionId}`);
  }

  if (input.runtimeMode !== undefined) {
    args.push(`--approval-mode=${ompApprovalModeForRuntimeMode(input.runtimeMode)}`);
  }

  for (const root of input.extraRoots ?? []) {
    if (root.trim().length > 0) args.push(`--add-dir=${root}`);
  }

  args.push(...baseLaunchArgs);

  if (input.disableTools === true) {
    args.push("--no-tools");
  } else if (input.mcpPluginDir !== undefined) {
    args.push("--plugin-dir", input.mcpPluginDir);
  }

  return {
    args,
    env: {
      ...input.environment,
      ...(profile === undefined ? {} : { OMP_PROFILE: profile }),
    },
  };
}

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Stages a session-scoped OMP portable plugin directory exposing T3's authenticated HTTP MCP
 * endpoint without modifying any project files. Automatically removed when the session scope closes.
 */
export const materializeOmpMcpPluginDir = Effect.fn("materializeOmpMcpPluginDir")(function* (
  cacheDir: string,
  mcpSession: McpProviderSessionConfig,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(cacheDir, { recursive: true });
  const pluginDir = yield* fs.makeTempDirectoryScoped({
    directory: cacheDir,
    prefix: "omp-t3-mcp-",
  });
  const manifest = encodeJsonString({
    name: "t3-code",
    version: "1.0.0",
    description: "T3 Code authenticated thread MCP bridge",
  });
  const mcpConfig = encodeJsonString({
    mcpServers: {
      "t3-code": {
        type: "http",
        url: mcpSession.endpoint,
        headers: {
          Authorization: mcpSession.authorizationHeader,
        },
      },
    },
  });
  yield* fs.writeFileString(path.join(pluginDir, "plugin.json"), manifest);
  yield* fs.writeFileString(path.join(pluginDir, "mcp.json"), mcpConfig);
  return pluginDir;
});
