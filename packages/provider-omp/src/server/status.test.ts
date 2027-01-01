import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { OmpSettings } from "../settings.ts";
import { makeFakeChildHandle } from "./fakeOmp.testkit.ts";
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
});
