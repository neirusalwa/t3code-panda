import type { ServerProviderSkill, ServerProviderSlashCommand } from "@t3tools/contracts/server";
import * as Predicate from "effect/Predicate";

const OMP_COMPACT_SLASH_COMMAND: ServerProviderSlashCommand = {
  name: "compact",
  description: "Summarize the conversation and reduce context usage",
  input: { hint: "Optional instructions" },
};

export interface OmpCompactCommand {
  readonly customInstructions?: string;
}

export function parseOmpCompactCommand(text: string): OmpCompactCommand | null {
  const trimmed = text.trim();
  if (trimmed === "/compact") return {};
  if (!trimmed.startsWith("/compact")) return null;
  const rest = trimmed.slice("/compact".length);
  if (rest.length === 0) return {};
  if (!/^\s/.test(rest)) return null;
  const customInstructions = rest.trim();
  return customInstructions.length === 0 ? {} : { customInstructions };
}

export function withOmpBuiltinSlashCommands(
  commands: ReadonlyArray<ServerProviderSlashCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  if (commands.some((command) => command.name === "compact")) {
    return commands;
  }
  return [OMP_COMPACT_SLASH_COMMAND, ...commands];
}

export interface OmpDiscoveredCommands {
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

function normalizeOmpSkillScope(scope: string | undefined): string | undefined {
  if (scope === undefined) return undefined;
  const normalized = scope.trim().toLowerCase();
  if (normalized === "global" || normalized === "personal") return "user";
  if (normalized === "workspace" || normalized === "local") return "project";
  return scope;
}

function subcommandHint(command: unknown): string | undefined {
  const subcommands = recordField(command, "subcommands");
  if (!Array.isArray(subcommands) || subcommands.length === 0) return undefined;
  const names = subcommands
    .map((entry) => recordString(entry, "name"))
    .filter((name): name is string => name !== undefined);
  return names.length === 0 ? undefined : `<${names.join("|")}>`;
}

/**
 * Parses OMP's `available_commands_update` array or `get_available_commands` response payload
 * into T3 slash commands (preserving hints and subcommand hints) and skills.
 */
export function parseOmpDiscoveredCommands(input: unknown): OmpDiscoveredCommands {
  const commands = Array.isArray(input) ? input : recordField(input, "commands");
  if (!Array.isArray(commands)) return { slashCommands: [], skills: [] };
  const slashCommands: Array<ServerProviderSlashCommand> = [];
  const skills: Array<ServerProviderSkill> = [];
  const seenCommands = new Set<string>();
  const seenSkills = new Set<string>();

  for (const command of commands) {
    const rawName = recordString(command, "name");
    if (rawName === undefined) continue;
    const description = recordString(command, "description");
    const source = recordString(command, "source");

    if (source === "skill") {
      const name = rawName.startsWith("skill:") ? rawName.slice("skill:".length).trim() : rawName;
      if (name.length === 0 || seenSkills.has(name)) continue;
      seenSkills.add(name);
      const sourceInfo = recordField(command, "sourceInfo");
      const path =
        recordString(sourceInfo, "path") ?? recordString(command, "path") ?? `omp:skill:${name}`;
      const scope = normalizeOmpSkillScope(
        recordString(sourceInfo, "scope") ?? recordString(command, "location"),
      );
      const displayName =
        recordString(command, "displayName") ?? recordString(sourceInfo, "displayName");
      const shortDescription =
        recordString(command, "shortDescription") ?? recordString(sourceInfo, "shortDescription");
      skills.push({
        name,
        path,
        enabled: true,
        ...(description === undefined ? {} : { description }),
        ...(scope === undefined ? {} : { scope }),
        ...(displayName === undefined ? {} : { displayName }),
        ...(shortDescription === undefined ? {} : { shortDescription }),
      });
      continue;
    }

    if (seenCommands.has(rawName)) continue;
    seenCommands.add(rawName);
    const inputHint =
      recordString(recordField(command, "input"), "hint") ?? subcommandHint(command);
    slashCommands.push({
      name: rawName,
      ...(description === undefined ? {} : { description }),
      ...(inputHint === undefined ? {} : { input: { hint: inputHint } }),
    });
  }

  return { slashCommands, skills };
}

function recordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

function recordString(input: unknown, key: string): string | undefined {
  const value = recordField(input, key);
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
