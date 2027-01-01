import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { VibeSettings } from "../settings.ts";
import { vibeInstanceEnvironment } from "./environment.ts";
import {
  buildInitialVibeProviderSnapshot,
  checkVibeProviderStatus,
  parseVibeAppServerConfig,
} from "./status.ts";

const decodeVibeSettings = Schema.decodeEffect(VibeSettings);
const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeMockProcessHandle(input: {
  readonly stdout: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly stderr?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly stdin?: Sink.Sink<void, Uint8Array, never, PlatformError.PlatformError>;
  readonly exitCode?: number;
}): ChildProcessSpawner.ChildProcessHandle {
  const exit = ChildProcessSpawner.ExitCode(input.exitCode ?? 0);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1234),
    exitCode: Effect.succeed(exit),
    exitStatus: Effect.succeed({ _tag: "Exited", code: exit }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: input.stdin ?? Sink.drain,
    stdout: input.stdout,
    stderr: input.stderr ?? Stream.empty,
    all: input.stdout,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

describe("Vibe status and passive model discovery", () => {
  it("converts passive vibe-app-server config/read models with thinkingLevels and filters locked models", () => {
    const parsed = parseVibeAppServerConfig({
      config: {
        activeModel: {
          name: "mistral-large-4-0",
          alias: "mistral-large-4-0",
          displayName: "Mistral Large 4",
          thinking: "high",
          thinkingLevels: ["low", "medium", "high"],
          maxContextLength: 1_048_576,
          supportsImages: true,
          requires: null,
        },
        defaultApprovalPolicy: "accept-edits",
        defaultAgent: "default",
        models: [
          {
            name: "mistral-large-4-0",
            alias: "mistral-large-4-0",
            displayName: "Mistral Large 4",
            thinking: "high",
            thinkingLevels: ["low", "medium", "high"],
            maxContextLength: 1_048_576,
            supportsImages: true,
            requires: null,
          },
          {
            name: "devstral-2-latest",
            alias: "devstral-2",
            displayName: "Devstral 2",
            thinking: "medium",
            thinkingLevels: ["off", "low", "medium", "high"],
            maxContextLength: 262_144,
            supportsImages: false,
            requires: null,
          },
          {
            name: "locked-model",
            alias: "locked-model",
            displayName: "Locked Plan Model",
            thinking: "high",
            thinkingLevels: ["high"],
            requires: { kind: "higher_plan" },
          },
        ],
      },
    });

    assert.isDefined(parsed);
    assert.strictEqual(parsed.defaultModelAlias, "mistral-large-4-0");
    assert.strictEqual(parsed.defaultApprovalPolicy, "accept-edits");
    assert.strictEqual(parsed.models.length, 2);
    assert.strictEqual(parsed.models[0]?.slug, "mistral-large-4-0");
    assert.strictEqual(parsed.models[0]?.name, "Mistral Large 4");
    assert.strictEqual(parsed.models[0]?.isDefault, true);
    assert.strictEqual(parsed.maxContextLengthByModel.get("mistral-large-4-0"), 1_048_576);
    assert.strictEqual(parsed.maxContextLengthByModel.get("devstral-2"), 262_144);
    assert.deepEqual(parsed.models[1]?.aliases, ["devstral-2-latest"]);

    const thinkingOption = parsed.models[0]?.capabilities?.optionDescriptors?.[0];
    assert.isDefined(thinkingOption);
    assert.strictEqual(thinkingOption.id, "thinking");
    assert.strictEqual(thinkingOption.type, "select");
    assert.strictEqual(thinkingOption.role, "reasoning");
    assert.strictEqual(thinkingOption.currentValue, "high");
    if (thinkingOption.type === "select") {
      assert.deepEqual(
        thinkingOption.options.map((opt) => ({
          id: opt.id,
          label: opt.label,
          isDefault: opt.isDefault,
        })),
        [
          { id: "low", label: "Low", isDefault: undefined },
          { id: "medium", label: "Medium", isDefault: undefined },
          { id: "high", label: "High", isDefault: true },
        ],
      );
    }
  });

  it.effect("builds an honest initial snapshot", () =>
    Effect.gen(function* () {
      const settings = yield* decodeVibeSettings({ enabled: true });
      const initial = yield* buildInitialVibeProviderSnapshot(settings);
      assert.strictEqual(initial.supportsTextGeneration, false);
      assert.strictEqual(initial.supportsConversationRollback, false);
      assert.strictEqual(initial.reportsContextWindow, true);
      assert.deepEqual(initial.supportedRuntimeModes, [
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ]);
    }),
  );

  it.effect(
    "discovers version and models passively via vibe-app-server without protocolVersion",
    () =>
      Effect.gen(function* () {
        const receivedAppServerMessages: Array<Record<string, unknown>> = [];
        const spawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (!ChildProcess.isStandardCommand(command)) {
                return yield* Effect.die("expected standard command");
              }
              if (command.command.includes("vibe-acp")) {
                return makeMockProcessHandle({
                  stdout: Stream.make(encoder.encode("vibe-acp 3.2.9\n")),
                });
              }
              const outQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
              const stdin = Sink.forEach<Uint8Array, void, never, never>((chunk) =>
                Effect.gen(function* () {
                  for (const line of decoder.decode(chunk).split("\n")) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;
                    const decoded = decodeJsonRecord(trimmed);
                    if (Option.isNone(decoded)) continue;
                    const msg = decoded.value;
                    receivedAppServerMessages.push(msg);
                    if (msg.method === "initialize") {
                      yield* Queue.offer(
                        outQueue,
                        encoder.encode(
                          `${JSON.stringify({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { serverInfo: { name: "vibe-app-server", version: "3.2.9" } },
                          })}\n`,
                        ),
                      );
                    } else if (msg.method === "config/read") {
                      yield* Queue.offer(
                        outQueue,
                        encoder.encode(
                          `${JSON.stringify({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: {
                              config: {
                                activeModel: {
                                  name: "mistral-large-4-0",
                                  alias: "mistral-large-4-0",
                                  displayName: "Mistral Large 4",
                                  thinking: "high",
                                  thinkingLevels: ["low", "medium", "high"],
                                  maxContextLength: 1_048_576,
                                  supportsImages: true,
                                  requires: null,
                                },
                                models: [
                                  {
                                    name: "mistral-large-4-0",
                                    alias: "mistral-large-4-0",
                                    displayName: "Mistral Large 4",
                                    thinking: "high",
                                    thinkingLevels: ["low", "medium", "high"],
                                    maxContextLength: 1_048_576,
                                    supportsImages: true,
                                    requires: null,
                                  },
                                ],
                              },
                            },
                          })}\n`,
                        ),
                      );
                      yield* Queue.end(outQueue);
                    }
                  }
                }),
              );
              return makeMockProcessHandle({
                stdout: Stream.fromQueue(outQueue),
                stdin,
              });
            }),
          ),
        );

        const settings = yield* decodeVibeSettings({ enabled: true });
        const status = yield* checkVibeProviderStatus(settings, {}).pipe(
          Effect.provide(spawnerLayer),
        );

        assert.strictEqual(status.installed, true);
        assert.strictEqual(status.version, "3.2.9");
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.models[0]?.slug, "mistral-large-4-0");
        assert.strictEqual(status.models[0]?.name, "Mistral Large 4");

        const initCall = receivedAppServerMessages.find((msg) => msg.method === "initialize");
        assert.isDefined(initCall);
        assert.notProperty(initCall.params as Record<string, unknown>, "protocolVersion");
        assert.isTrue(receivedAppServerMessages.some((msg) => msg.method === "initialized"));
        assert.isTrue(receivedAppServerMessages.some((msg) => msg.method === "config/read"));
      }),
  );

  it.effect("falls back to default model cleanly when vibe-app-server is missing", () =>
    Effect.gen(function* () {
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) {
            return Effect.die("expected standard command");
          }
          if (command.command.includes("vibe-acp")) {
            return Effect.succeed(
              makeMockProcessHandle({
                stdout: Stream.make(encoder.encode("vibe-acp 3.2.9\n")),
              }),
            );
          }
          return Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              pathOrDescriptor: command.command,
            }),
          );
        }),
      );

      const settings = yield* decodeVibeSettings({ enabled: true });
      const status = yield* checkVibeProviderStatus(settings, {}).pipe(
        Effect.provide(spawnerLayer),
      );

      assert.strictEqual(status.installed, true);
      assert.strictEqual(status.version, "3.2.9");
      assert.strictEqual(status.status, "ready");
      assert.strictEqual(status.models.length, 1);
      assert.strictEqual(status.models[0]?.slug, "default");
    }),
  );

  it.effect(
    "strips ambient MISTRAL_API_KEY and VIBE_API_KEY unless explicitly configured on the instance",
    () =>
      Effect.gen(function* () {
        const hostEnv: NodeJS.ProcessEnv = {
          PATH: "/usr/bin",
          MISTRAL_API_KEY: "ambient-mistral-key",
          VIBE_API_KEY: "ambient-vibe-key",
          VIBE_HOME: "/custom/vibe",
        };
        const stripped = yield* vibeInstanceEnvironment(undefined).pipe(
          Effect.provideService(HostProcess.Environment, hostEnv),
        );
        assert.isUndefined(stripped.MISTRAL_API_KEY);
        assert.isUndefined(stripped.VIBE_API_KEY);
        assert.strictEqual(stripped.VIBE_HOME, "/custom/vibe");

        const explicit = yield* vibeInstanceEnvironment([
          { name: "MISTRAL_API_KEY", value: "instance-mistral-key", sensitive: true },
        ]).pipe(Effect.provideService(HostProcess.Environment, hostEnv));
        assert.strictEqual(explicit.MISTRAL_API_KEY, "instance-mistral-key");
        assert.isUndefined(explicit.VIBE_API_KEY);
      }),
  );
});
