import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { OmpSettings } from "../settings.ts";
import { makeFakeChildHandle } from "./fakeOmp.testkit.ts";
import { buildOmpRpcLaunch, ompInstanceEnvironment, resolveOmpLaunchArgs } from "./launch.ts";
import { buildInitialOmpProviderSnapshot, checkOmpProviderStatus } from "./status.ts";

const decodeOmpSettings = Schema.decodeSync(OmpSettings);

describe("OMP provider status probe", () => {
  it.effect("returns disabled snapshot without spawning OMP", () =>
    Effect.gen(function* () {
      let spawns = 0;
      const spawner = ChildProcessSpawner.make(() => {
        spawns += 1;
        return Effect.die("should not spawn");
      });
      const initial = yield* buildInitialOmpProviderSnapshot(decodeOmpSettings({ enabled: false }));
      assert.isFalse(initial.enabled);
      assert.equal(initial.status, "disabled");

      const checked = yield* checkOmpProviderStatus(decodeOmpSettings({ enabled: false })).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.isFalse(checked.enabled);
      assert.equal(spawns, 0);
    }),
  );

  it.effect(
    "discovers models, startup commands, and usage limits passively without calling get_commands",
    () =>
      Effect.gen(function* () {
        const seenCommands: Array<ReadonlyArray<string>> = [];
        const seenRpcTypes: Array<string> = [];

        const spawner = ChildProcessSpawner.make((command) => {
          const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
          seenCommands.push(args);

          if (args.includes("--version")) {
            return Effect.succeed(
              makeFakeChildHandle({
                pid: ChildProcessSpawner.ProcessId(10),
                stdout: Stream.make(new TextEncoder().encode("omp/19.9.2\n")),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
              }),
            );
          }

          if (args.includes("usage") && args.includes("--json")) {
            const usagePayload = {
              generatedAt: 1798843198886,
              reports: [
                {
                  provider: "stencil",
                  limits: [
                    {
                      id: "stencil:5h",
                      label: "omp pass",
                      scope: { provider: "stencil", windowId: "5h" },
                      window: { id: "5h", label: "5 Hour", durationMs: 18000000 },
                      amount: { usedFraction: 0.12, unit: "percent" },
                    },
                  ],
                  metadata: { email: "dev@example.com", subscriptionPlan: "Core" },
                },
              ],
            };
            return Effect.succeed(
              makeFakeChildHandle({
                pid: ChildProcessSpawner.ProcessId(11),
                stdout: Stream.make(new TextEncoder().encode(JSON.stringify(usagePayload))),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
              }),
            );
          }

          return Effect.gen(function* () {
            const stdoutQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
            const emit = (record: Record<string, unknown>) =>
              Queue.offer(
                stdoutQueue,
                new TextEncoder().encode(`${JSON.stringify(record)}\n`),
              ).pipe(Effect.asVoid);

            yield* emit({
              type: "ready",
              protocolVersion: 1,
              supportedProtocolVersions: [1, 2],
              maxFrameBytes: 1_048_576,
              maxReassembledFrameBytes: 67_108_864,
              supportsBashExcludeFromContext: true,
            });
            yield* emit({
              type: "available_commands_update",
              commands: [
                {
                  name: "security",
                  description: "Run OMP security scan",
                  subcommands: [{ name: "plan" }, { name: "scan" }],
                  source: "builtin",
                },
                {
                  name: "skill:poteto-mode",
                  description: "Poteto workflow",
                  source: "skill",
                },
              ],
            });

            const stdinSink = Sink.forEach((bytes: Uint8Array) => {
              const lines = new TextDecoder().decode(bytes).split("\n").filter(Boolean);
              return Effect.forEach(
                lines,
                (line) => {
                  const msg = JSON.parse(line) as Record<string, unknown>;
                  const type = String(msg["type"]);
                  seenRpcTypes.push(type);
                  if (type === "negotiate_protocol") {
                    return emit({ id: msg["id"], type: "response", command: type, success: true });
                  }
                  if (type === "get_state") {
                    return emit({
                      id: msg["id"],
                      type: "response",
                      command: type,
                      success: true,
                      data: {
                        model: { provider: "stencil", id: "deepseek/deepseek-v4.1-flash" },
                        thinkingLevel: "high",
                        configuredThinkingLevel: "high",
                        isSettled: true,
                      },
                    });
                  }
                  if (type === "get_available_models") {
                    return emit({
                      id: msg["id"],
                      type: "response",
                      command: type,
                      success: true,
                      data: {
                        models: [
                          {
                            provider: "stencil",
                            id: "deepseek/deepseek-v4.1-flash",
                            name: "DeepSeek V4.1 Flash",
                            reasoning: true,
                            thinking: { efforts: ["low", "high", "max"] },
                          },
                        ],
                      },
                    });
                  }
                  return emit({
                    id: msg["id"],
                    type: "response",
                    command: type,
                    success: false,
                    error: `Unknown command: ${type}`,
                  });
                },
                { discard: true },
              );
            });

            return makeFakeChildHandle({
              pid: ChildProcessSpawner.ProcessId(12),
              stdin: stdinSink as never,
              stdout: Stream.fromQueue(stdoutQueue),
              kill: () => Queue.end(stdoutQueue).pipe(Effect.asVoid),
              getInputFd: () => stdinSink as never,
            });
          });
        });

        const snapshot = yield* checkOmpProviderStatus(
          decodeOmpSettings({ enabled: true, profile: "work" }),
          undefined,
          undefined,
          undefined,
          Effect.succeed(true),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        assert.isTrue(snapshot.installed);
        assert.equal(snapshot.version, "19.9.2");
        assert.equal(snapshot.status, "ready");
        assert.equal(snapshot.auth.status, "authenticated");
        assert.equal(snapshot.auth.email, "dev@example.com");
        assert.equal(snapshot.auth.label, "Core");

        // Never calls Pi's get_commands.
        assert.notInclude(seenRpcTypes, "get_commands");
        // Passive RPC probe uses --mode rpc-ui --no-title --no-session --no-tools and profile.
        const rpcLaunch = seenCommands.find((args) => args.includes("rpc-ui"));
        assert.isDefined(rpcLaunch);
        assert.include(rpcLaunch!, "--no-title");
        assert.include(rpcLaunch!, "--no-session");
        assert.include(rpcLaunch!, "--no-tools");
        assert.include(rpcLaunch!, "--profile=work");

        // Catalog, startup commands, skills, and quota bars populated.
        assert.isTrue(
          snapshot.models.some((m) => m.slug === "stencil/deepseek/deepseek-v4.1-flash"),
        );
        assert.isTrue(snapshot.slashCommands.some((c) => c.name === "security"));
        assert.isTrue(snapshot.skills.some((s) => s.name === "poteto-mode"));
        assert.lengthOf(snapshot.usageLimits?.windows ?? [], 1);
        assert.equal(snapshot.usageLimits?.windows[0]?.usedPercent, 12);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not execute `omp usage --json` when usageAccess resolves to false", () =>
    Effect.gen(function* () {
      const seenCommands: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
        seenCommands.push(args);

        if (args.includes("--version")) {
          return Effect.succeed(
            makeFakeChildHandle({
              pid: ChildProcessSpawner.ProcessId(20),
              stdout: Stream.make(new TextEncoder().encode("omp/19.9.2\n")),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
            }),
          );
        }

        if (args.includes("usage")) {
          return Effect.die("omp usage --json must not run without usageAccess");
        }

        return Effect.gen(function* () {
          const stdoutQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
          const emit = (record: Record<string, unknown>) =>
            Queue.offer(stdoutQueue, new TextEncoder().encode(`${JSON.stringify(record)}\n`)).pipe(
              Effect.asVoid,
            );
          yield* emit({
            type: "ready",
            protocolVersion: 1,
            supportedProtocolVersions: [1, 2],
          });
          const stdinSink = Sink.forEach((bytes: Uint8Array) => {
            const lines = new TextDecoder().decode(bytes).split("\n").filter(Boolean);
            return Effect.forEach(
              lines,
              (line) => {
                const msg = JSON.parse(line) as Record<string, unknown>;
                const type = String(msg["type"]);
                if (type === "get_state") {
                  return emit({
                    id: msg["id"],
                    type: "response",
                    command: type,
                    success: true,
                    data: {
                      model: { provider: "stencil", id: "deepseek/deepseek-v4.1-flash" },
                      isSettled: true,
                    },
                  });
                }
                if (type === "get_available_models") {
                  return emit({
                    id: msg["id"],
                    type: "response",
                    command: type,
                    success: true,
                    data: {
                      models: [
                        {
                          provider: "stencil",
                          id: "deepseek/deepseek-v4.1-flash",
                          name: "DeepSeek V4.1 Flash",
                        },
                      ],
                    },
                  });
                }
                if (type === "get_available_commands") {
                  return emit({
                    id: msg["id"],
                    type: "response",
                    command: type,
                    success: true,
                    data: { commands: [] },
                  });
                }
                return emit({ id: msg["id"], type: "response", command: type, success: true });
              },
              { discard: true },
            );
          });
          return makeFakeChildHandle({
            pid: ChildProcessSpawner.ProcessId(21),
            stdin: stdinSink as never,
            stdout: Stream.fromQueue(stdoutQueue),
            kill: () => Queue.end(stdoutQueue).pipe(Effect.asVoid),
            getInputFd: () => stdinSink as never,
          });
        });
      });

      const snapshot = yield* checkOmpProviderStatus(
        decodeOmpSettings({ enabled: true }),
        {},
        undefined,
        undefined,
        Effect.succeed(false),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      assert.equal(snapshot.status, "ready");
      assert.isFalse(seenCommands.some((args) => args.includes("usage")));
      assert.isTrue(snapshot.usageLimits?.needsUsageAccess);
      assert.deepEqual(snapshot.usageLimits?.windows, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "strips ambient API credentials from host env while preserving explicit instance credentials",
    () =>
      Effect.gen(function* () {
        const hostEnv: NodeJS.ProcessEnv = {
          PATH: "/usr/bin",
          OPENAI_API_KEY: "ambient-openai",
          ANTHROPIC_API_KEY: "ambient-anthropic",
          ANTHROPIC_OAUTH_TOKEN: "ambient-oauth",
          GEMINI_API_KEY: "ambient-gemini",
          MISTRAL_API_KEY: "ambient-mistral",
          STENCIL_API_KEY: "ambient-stencil",
          PI_API_KEY: "ambient-pi",
          OMP_API_KEY: "ambient-omp",
          CUSTOM_KEEP: "kept",
        };
        const stripped = yield* ompInstanceEnvironment(undefined).pipe(
          Effect.provideService(HostProcess.Environment, hostEnv),
        );
        assert.isUndefined(stripped.OPENAI_API_KEY);
        assert.isUndefined(stripped.ANTHROPIC_API_KEY);
        assert.isUndefined(stripped.ANTHROPIC_OAUTH_TOKEN);
        assert.isUndefined(stripped.GEMINI_API_KEY);
        assert.isUndefined(stripped.MISTRAL_API_KEY);
        assert.isUndefined(stripped.STENCIL_API_KEY);
        assert.isUndefined(stripped.PI_API_KEY);
        assert.isUndefined(stripped.OMP_API_KEY);
        assert.equal(stripped.CUSTOM_KEEP, "kept");

        const explicit = yield* ompInstanceEnvironment([
          { name: "OPENAI_API_KEY", value: "instance-openai", sensitive: true },
        ]).pipe(Effect.provideService(HostProcess.Environment, hostEnv));
        assert.equal(explicit.OPENAI_API_KEY, "instance-openai");
        assert.isUndefined(explicit.ANTHROPIC_API_KEY);
      }),
  );

  it("clears OMP_PROFILE and PI_PROFILE when profile is default and strips extension flags with --no-tools", () => {
    const resolved = resolveOmpLaunchArgs(
      "--extension ./ext-a.ts --extension=./ext-b.ts -e ./ext-c.ts --hook ./hook-a.ts --hook=./hook-b.ts --trusted-extension ./trust-a.ts --trusted-extension=./trust-b.ts --tools bash --offline",
    );
    assert.isTrue(resolved.ok);
    if (!resolved.ok) return;

    const noToolsLaunch = buildOmpRpcLaunch({
      settings: decodeOmpSettings({ enabled: true, profile: "default" }),
      launchArgs: resolved.args,
      environment: { OMP_PROFILE: "work", PI_PROFILE: "legacy", PATH: "/usr/bin" },
      ephemeral: true,
      disableTools: true,
    });
    assert.include(noToolsLaunch.args, "--no-tools");
    assert.include(noToolsLaunch.args, "--offline");
    assert.notInclude(noToolsLaunch.args, "--extension");
    assert.notInclude(noToolsLaunch.args, "-e");
    assert.notInclude(noToolsLaunch.args, "--hook");
    assert.notInclude(noToolsLaunch.args, "--trusted-extension");
    assert.notInclude(noToolsLaunch.args, "--tools");
    assert.notInclude(noToolsLaunch.args, "./ext-a.ts");
    assert.notInclude(noToolsLaunch.args, "./ext-b.ts");
    assert.notInclude(noToolsLaunch.args, "./ext-c.ts");
    assert.notInclude(noToolsLaunch.args, "./hook-a.ts");
    assert.notInclude(noToolsLaunch.args, "./hook-b.ts");
    assert.notInclude(noToolsLaunch.args, "./trust-a.ts");
    assert.notInclude(noToolsLaunch.args, "./trust-b.ts");
    assert.isUndefined(noToolsLaunch.env.OMP_PROFILE);
    assert.isUndefined(noToolsLaunch.env.PI_PROFILE);
    assert.equal(noToolsLaunch.env.PATH, "/usr/bin");

    const normalLaunch = buildOmpRpcLaunch({
      settings: decodeOmpSettings({ enabled: true, profile: "staging" }),
      launchArgs: resolved.args,
      environment: { OMP_PROFILE: "work", PI_PROFILE: "legacy" },
    });
    assert.include(normalLaunch.args, "--extension");
    assert.include(normalLaunch.args, "-e");
    assert.include(normalLaunch.args, "--hook");
    assert.include(normalLaunch.args, "--trusted-extension");
    assert.include(normalLaunch.args, "--profile=staging");
    assert.equal(normalLaunch.env.OMP_PROFILE, "staging");
    assert.isUndefined(normalLaunch.env.PI_PROFILE);

    const explicitNoTools = resolveOmpLaunchArgs(
      "--no-tools --extension ./ext-a.ts --hook ./hook-a.ts --offline",
    );
    assert.isTrue(explicitNoTools.ok);
    if (!explicitNoTools.ok) return;
    const explicitNoToolsLaunch = buildOmpRpcLaunch({
      settings: decodeOmpSettings({ enabled: true }),
      launchArgs: explicitNoTools.args,
      environment: { PATH: "/usr/bin" },
      mcpPluginDir: "/tmp/t3-omp-mcp",
    });
    assert.equal(explicitNoToolsLaunch.args.filter((arg) => arg === "--no-tools").length, 1);
    assert.include(explicitNoToolsLaunch.args, "--offline");
    assert.notInclude(explicitNoToolsLaunch.args, "--extension");
    assert.notInclude(explicitNoToolsLaunch.args, "./ext-a.ts");
    assert.notInclude(explicitNoToolsLaunch.args, "--hook");
    assert.notInclude(explicitNoToolsLaunch.args, "--plugin-dir");
    assert.notInclude(explicitNoToolsLaunch.args, "/tmp/t3-omp-mcp");
  });

  it.effect(
    "strips ambient profile aliases from host env when instance configures PI_PROFILE or OMP_PROFILE",
    () =>
      Effect.gen(function* () {
        const hostEnv: NodeJS.ProcessEnv = {
          PATH: "/usr/bin",
          OMP_PROFILE: "personal",
          PI_PROFILE: "legacy",
        };
        const resolved = yield* ompInstanceEnvironment([
          { name: "PI_PROFILE", value: "corp", sensitive: false },
        ]).pipe(Effect.provideService(HostProcess.Environment, hostEnv));
        assert.isUndefined(resolved.OMP_PROFILE);
        assert.equal(resolved.PI_PROFILE, "corp");
      }),
  );
});
