import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { OmpSettings } from "../settings.ts";
import { makeOmpAdapter, type OmpAdapterOptions } from "./adapter.ts";
import type { OmpRpcRecord } from "./rpc.ts";

export const OMP_INSTANCE_ID = ProviderInstanceId.make("omp-test");
export const FAKE_OMP_SESSION_FILE = "/fake/.omp/agent/sessions/2027-01-01_session-1.jsonl";
const decodeOmpSettings = Schema.decodeSync(OmpSettings);

export interface FakeOmpSpawn {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Record<string, string | undefined>;
  readonly cwd: string | undefined;
}

export interface FakeOmpHandlers {
  readonly onPrompt?: (record: OmpRpcRecord, ctx: FakeOmpControl) => Effect.Effect<void>;
  readonly onSteer?: (record: OmpRpcRecord, ctx: FakeOmpControl) => Effect.Effect<void>;
  readonly onAbort?: (record: OmpRpcRecord, ctx: FakeOmpControl) => Effect.Effect<void>;
  readonly onUiResponse?: (record: OmpRpcRecord, ctx: FakeOmpControl) => Effect.Effect<void>;
  readonly onNewSession?: (record: OmpRpcRecord, ctx: FakeOmpControl) => Effect.Effect<void>;
  readonly onSwitchSession?: (record: OmpRpcRecord, ctx: FakeOmpControl) => Effect.Effect<void>;
  readonly onSetModel?: (record: OmpRpcRecord, ctx: FakeOmpControl) => Effect.Effect<void>;
  readonly onSetThinkingLevel?: (record: OmpRpcRecord, ctx: FakeOmpControl) => Effect.Effect<void>;
  readonly hangGetState?: boolean;
  readonly onGetStateHanging?: Deferred.Deferred<void>;
}

export interface FakeOmpControl {
  readonly emit: (record: OmpRpcRecord) => Effect.Effect<void>;
  readonly emitAll: (...records: ReadonlyArray<OmpRpcRecord>) => Effect.Effect<void>;
  readonly crashStdout: Effect.Effect<void>;
  readonly closeStdout: Effect.Effect<void>;
  readonly requests: () => ReadonlyArray<OmpRpcRecord>;
  readonly requestsOf: (type: string) => ReadonlyArray<OmpRpcRecord>;
  readonly takeRequest: (type: string) => Effect.Effect<OmpRpcRecord>;
  readonly lastSpawn: () => FakeOmpSpawn;
  readonly setSessionFile: (file: string) => void;
  readonly setMessages: (messages: ReadonlyArray<OmpRpcRecord>) => void;
  readonly setStatePatch: (patch: OmpRpcRecord) => void;
  readonly setStats: (stats: OmpRpcRecord) => void;
}

export interface FakeOmp extends FakeOmpControl {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
}

export const makeFakeChildHandle = (
  overrides: Partial<Parameters<typeof ChildProcessSpawner.makeHandle>[0]> = {},
) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(777),
    exitCode: Effect.never,
    exitStatus: Effect.never,
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    ...overrides,
  });

export const makeFakeOmp = Effect.fn("makeFakeOmp")(function* (handlers: FakeOmpHandlers = {}) {
  const stdoutQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const requestQueue = yield* Queue.unbounded<OmpRpcRecord>();
  const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  const allRequests: Array<OmpRpcRecord> = [];
  const spawns: Array<FakeOmpSpawn> = [];
  let currentSessionFile = FAKE_OMP_SESSION_FILE;
  let sessionCounter = 1;
  let storedMessages: Array<OmpRpcRecord> = [];
  let statePatch: OmpRpcRecord = {};
  let sessionStats: OmpRpcRecord = {
    sessionId: "omp-session-1",
    tokens: { input: 100, output: 40, reasoning: 0, cacheRead: 20, cacheWrite: 0, total: 160 },
    cost: 0.001,
    premiumRequests: 0,
    contextUsage: { tokens: 120, contextWindow: 200_000, percent: 0.06 },
  };

  const emit = (record: OmpRpcRecord) =>
    Queue.offer(stdoutQueue, new TextEncoder().encode(`${JSON.stringify(record)}\n`)).pipe(
      Effect.asVoid,
    );

  const emitAll = (...records: ReadonlyArray<OmpRpcRecord>) =>
    Effect.forEach(records, emit, { discard: true });

  const control: FakeOmpControl = {
    emit,
    emitAll,
    crashStdout: Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(1)).pipe(
      Effect.andThen(Queue.end(stdoutQueue)),
      Effect.asVoid,
    ),
    closeStdout: Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(0)).pipe(
      Effect.andThen(Queue.end(stdoutQueue)),
      Effect.asVoid,
    ),
    requests: () => [...allRequests],
    requestsOf: (type) => allRequests.filter((r) => r["type"] === type),
    takeRequest: (type) =>
      Effect.gen(function* () {
        while (true) {
          const req = yield* Queue.take(requestQueue);
          if (req["type"] === type) return req;
        }
      }),
    lastSpawn: () => spawns.at(-1)!,
    setSessionFile: (file) => {
      currentSessionFile = file;
    },
    setMessages: (messages) => {
      storedMessages = [...messages];
    },
    setStatePatch: (patch) => {
      statePatch = { ...statePatch, ...patch };
    },
    setStats: (stats) => {
      sessionStats = stats;
    },
  };

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag === "StandardCommand") {
        spawns.push({
          command: command.command,
          args: command.args.map(String),
          env: (command.options.env ?? {}) as Record<string, string | undefined>,
          cwd: command.options.cwd,
        });
      }

      yield* emit({
        type: "ready",
        protocolVersion: 1,
        supportedProtocolVersions: [1, 2],
        maxFrameBytes: 1_048_576,
        maxReassembledFrameBytes: 67_108_864,
        supportsBashExcludeFromContext: true,
      });

      const handleInbound = (record: OmpRpcRecord): Effect.Effect<void> =>
        Effect.gen(function* () {
          allRequests.push(record);
          yield* Queue.offer(requestQueue, record);
          const type = String(record["type"] ?? "");
          const id = record["id"];

          if (type === "extension_ui_response") {
            if (handlers.onUiResponse) yield* handlers.onUiResponse(record, control);
            return;
          }

          if (
            type === "negotiate_protocol" ||
            type === "set_subagent_subscription" ||
            type === "set_ask_dialog" ||
            type === "set_session_name" ||
            type === "cancel_subagent"
          ) {
            yield* emit({ id, type: "response", command: type, success: true });
            return;
          }

          if (type === "get_state") {
            if (handlers.hangGetState) {
              if (handlers.onGetStateHanging) {
                yield* Deferred.succeed(handlers.onGetStateHanging, undefined);
              }
              return;
            }
            yield* emit({
              id,
              type: "response",
              command: "get_state",
              success: true,
              data: {
                sessionId: `omp-session-${sessionCounter}`,
                sessionFile: currentSessionFile,
                model: {
                  provider: "stencil",
                  id: "deepseek/deepseek-v4.1-flash",
                  contextWindow: 200_000,
                },
                thinkingLevel: "high",
                configuredThinkingLevel: "high",
                isStreaming: false,
                isCompacting: false,
                hasPendingAsyncWork: false,
                isSettled: true,
                contextUsage: { tokens: 120, contextWindow: 200_000, percent: 0.06 },
                ...statePatch,
              },
            });
            return;
          }

          if (type === "get_available_models") {
            yield* emit({
              id,
              type: "response",
              command: "get_available_models",
              success: true,
              data: {
                models: [
                  {
                    provider: "stencil",
                    id: "deepseek/deepseek-v4.1-flash",
                    name: "DeepSeek V4.1 Flash",
                    contextWindow: 200_000,
                    thinking: { efforts: ["low", "high", "max"] },
                  },
                ],
              },
            });
            return;
          }

          if (type === "set_model") {
            if (handlers.onSetModel) {
              yield* handlers.onSetModel(record, control);
              return;
            }
            yield* emit({
              id,
              type: "response",
              command: "set_model",
              success: true,
              data: {
                provider: record["provider"],
                id: record["modelId"],
                contextWindow: 200_000,
              },
            });
            return;
          }

          if (type === "set_thinking_level") {
            if (handlers.onSetThinkingLevel) {
              yield* handlers.onSetThinkingLevel(record, control);
              return;
            }
            yield* emit({ id, type: "response", command: "set_thinking_level", success: true });
            return;
          }

          if (type === "get_session_stats") {
            yield* emit({
              id,
              type: "response",
              command: "get_session_stats",
              success: true,
              data: sessionStats,
            });
            return;
          }

          if (type === "get_messages") {
            yield* emit({
              id,
              type: "response",
              command: "get_messages",
              success: true,
              data: { messages: storedMessages },
            });
            return;
          }

          if (type === "new_session") {
            if (handlers.onNewSession) {
              yield* handlers.onNewSession(record, control);
              return;
            }
            sessionCounter += 1;
            currentSessionFile = `/fake/.omp/agent/sessions/2027-01-01_session-${sessionCounter}.jsonl`;
            storedMessages = [];
            yield* emit({
              id,
              type: "response",
              command: "new_session",
              success: true,
              data: { cancelled: false },
            });
            return;
          }

          if (type === "fork") {
            sessionCounter += 1;
            currentSessionFile = `/fake/.omp/agent/sessions/2027-01-01_fork-${sessionCounter}.jsonl`;
            yield* emit({
              id,
              type: "response",
              command: "fork",
              success: true,
              data: { cancelled: false },
            });
            return;
          }

          if (type === "switch_session") {
            if (handlers.onSwitchSession) {
              yield* handlers.onSwitchSession(record, control);
              return;
            }
            if (typeof record["sessionPath"] === "string") {
              currentSessionFile = record["sessionPath"];
            }
            yield* emit({
              id,
              type: "response",
              command: "switch_session",
              success: true,
              data: { cancelled: false },
            });
            return;
          }

          if (type === "prompt") {
            storedMessages.push({
              role: "user",
              content: [{ type: "text", text: String(record["message"] ?? "") }],
            });
            if (handlers.onPrompt) {
              yield* handlers.onPrompt(record, control);
              return;
            }
            const reply = `Echo: ${String(record["message"] ?? "")}`;
            storedMessages.push({
              role: "assistant",
              content: [{ type: "text", text: reply }],
            });
            yield* emitAll(
              { id, type: "response", command: "prompt", success: true },
              { type: "agent_start" },
              { type: "message_start", message: { role: "assistant" } },
              {
                type: "message_update",
                assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: reply },
              },
              {
                type: "message_update",
                assistantMessageEvent: { type: "text_end", contentIndex: 0, content: reply },
              },
              {
                type: "message_end",
                message: {
                  role: "assistant",
                  provider: "stencil",
                  model: "deepseek/deepseek-v4.1-flash",
                  content: [{ type: "text", text: reply }],
                  usage: { input: 50, output: 20, cacheRead: 10, cacheWrite: 0, totalTokens: 80 },
                  stopReason: "stop",
                },
              },
              { type: "agent_end", messages: [], isTerminal: true, yielded: true },
              {
                type: "prompt_result",
                id,
                agentInvoked: true,
                status: "completed",
                sessionSettled: true,
              },
              { type: "session_settled" },
            );
            return;
          }

          if (type === "steer") {
            if (handlers.onSteer) {
              yield* handlers.onSteer(record, control);
              return;
            }
            yield* emit({ id, type: "response", command: "steer", success: true });
            return;
          }

          if (type === "abort") {
            if (handlers.onAbort) {
              yield* handlers.onAbort(record, control);
              return;
            }
            yield* emitAll(
              { id, type: "response", command: "abort", success: true },
              { type: "session_settled" },
            );
            return;
          }

          yield* emit({ id, type: "response", command: type, success: true });
        });

      const stdinSink = Sink.forEach((bytes: Uint8Array) => {
        const lines = new TextDecoder().decode(bytes).split("\n").filter(Boolean);
        return Effect.forEach(lines, (line) => handleInbound(JSON.parse(line) as OmpRpcRecord), {
          discard: true,
        });
      });

      return makeFakeChildHandle({
        stdin: stdinSink as never,
        stdout: Stream.fromQueue(stdoutQueue),
        exitCode: Deferred.await(exitDeferred),
        kill: () =>
          Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(0)).pipe(
            Effect.andThen(Queue.end(stdoutQueue)),
            Effect.asVoid,
          ),
        getInputFd: () => stdinSink as never,
      });
    }),
  );

  return { ...control, spawner } satisfies FakeOmp;
});

export const makeFakeOmpAdapter = Effect.fn("makeFakeOmpAdapter")(function* (
  fake: FakeOmp,
  overrides: Partial<OmpAdapterOptions> & {
    readonly settingsOverrides?: Partial<OmpSettings>;
  } = {},
) {
  const settings = decodeOmpSettings({
    enabled: true,
    ...overrides.settingsOverrides,
  });
  return yield* makeOmpAdapter({
    instanceId: overrides.instanceId ?? OMP_INSTANCE_ID,
    settings,
    environment: overrides.environment ?? {},
    ...(overrides.onUsageLimits === undefined ? {} : { onUsageLimits: overrides.onUsageLimits }),
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));
});
