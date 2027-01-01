import { assert, describe, it } from "@effect/vitest";

import {
  parseOmpCompactCommand,
  parseOmpDiscoveredCommands,
  withOmpBuiltinSlashCommands,
} from "./commands.ts";

describe("OMP commands parsing", () => {
  it("parses available_commands_update with subcommands, hints, and skills", () => {
    const parsed = parseOmpDiscoveredCommands([
      {
        name: "security",
        description: "Plan and run OMP-native security scans",
        input: { hint: "<plan|scan|status>" },
        subcommands: [
          { name: "plan", description: "Create a plan" },
          { name: "scan", description: "Run scan" },
        ],
        source: "builtin",
      },
      {
        name: "goal",
        description: "Manage autonomous goals",
        subcommands: [{ name: "set" }, { name: "show" }, { name: "drop" }],
        source: "builtin",
      },
      {
        name: "skill:poteto-mode",
        description: "Work in poteto mode",
        source: "skill",
        sourceInfo: { path: "/skills/poteto-mode/SKILL.md", scope: "global" },
      },
      {
        name: "goal",
        description: "Duplicate ignored",
        source: "file",
      },
    ]);

    assert.lengthOf(parsed.slashCommands, 2);
    assert.deepEqual(parsed.slashCommands[0], {
      name: "security",
      description: "Plan and run OMP-native security scans",
      input: { hint: "<plan|scan|status>" },
    });
    assert.deepEqual(parsed.slashCommands[1], {
      name: "goal",
      description: "Manage autonomous goals",
      input: { hint: "<set|show|drop>" },
    });

    assert.lengthOf(parsed.skills, 1);
    assert.deepEqual(parsed.skills[0], {
      name: "poteto-mode",
      path: "/skills/poteto-mode/SKILL.md",
      enabled: true,
      description: "Work in poteto mode",
      scope: "user",
    });
  });

  it("ensures /compact is advertised without duplicating it", () => {
    const added = withOmpBuiltinSlashCommands([{ name: "plan", description: "Plan mode" }]);
    assert.equal(added[0]?.name, "compact");

    const preserved = withOmpBuiltinSlashCommands([
      { name: "compact", description: "OMP native compact" },
    ]);
    assert.lengthOf(preserved, 1);
    assert.equal(preserved[0]?.description, "OMP native compact");
  });

  it("parses /compact slash commands with optional instructions", () => {
    assert.deepEqual(parseOmpCompactCommand("/compact"), {});
    assert.deepEqual(parseOmpCompactCommand("  /compact focus on auth  "), {
      customInstructions: "focus on auth",
    });
    assert.isNull(parseOmpCompactCommand("/compaction"));
    assert.isNull(parseOmpCompactCommand("hello"));
  });
});
