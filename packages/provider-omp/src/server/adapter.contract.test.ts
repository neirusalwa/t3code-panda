import { assert } from "@effect/vitest";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { OMP_PROVIDER } from "./adapter.ts";
import { makeFakeOmp, makeFakeOmpAdapter } from "./fakeOmp.testkit.ts";

AdapterContract.suite("OmpAdapter", {
  driver: OMP_PROVIDER,
  defaultModel: "default",
  symlinkedWorkspace: HostProcess.Platform.defaultValue() !== "win32",
  basicTurn: () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp();
      const adapter = yield* makeFakeOmpAdapter(fake);
      return { adapter };
    }),
  multiTurn: () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp();
      const adapter = yield* makeFakeOmpAdapter(fake);
      return { adapter };
    }),
  idle: () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp();
      const adapter = yield* makeFakeOmpAdapter(fake);
      return { adapter };
    }),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let promptId: unknown;
      const fake = yield* makeFakeOmp({
        onPrompt: (record, ctx) =>
          Effect.gen(function* () {
            promptId = record["id"];
            yield* ctx.emitAll(
              { id: record["id"], type: "response", command: "prompt", success: true },
              { type: "agent_start" },
              { type: "message_start", message: { role: "assistant" } },
              {
                type: "message_update",
                assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Working..." },
              },
            );
            yield* Deferred.succeed(started, undefined);
          }),
        onAbort: (record, ctx) =>
          ctx.emitAll(
            { id: record["id"], type: "response", command: "abort", success: true },
            {
              type: "prompt_result",
              id: promptId,
              agentInvoked: true,
              status: "aborted",
              sessionSettled: true,
            },
            { type: "session_settled" },
          ),
      });
      const adapter = yield* makeFakeOmpAdapter(fake);
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
      };
    }),
  runtimeRequest: () =>
    Effect.gen(function* () {
      let promptId: unknown;
      let receivedApproval = false;
      const fake = yield* makeFakeOmp({
        onPrompt: (record, ctx) =>
          Effect.gen(function* () {
            promptId = record["id"];
            yield* ctx.emitAll(
              { id: record["id"], type: "response", command: "prompt", success: true },
              { type: "agent_start" },
              {
                type: "extension_ui_request",
                id: "ui-approve-1",
                method: "select",
                approval: true,
                title: "Allow bash?",
                message: "Run echo hello",
                options: ["Approve Once", "Approve for Session", "Deny"],
              },
            );
          }),
        onUiResponse: (record, ctx) =>
          Effect.gen(function* () {
            if (record["id"] === "ui-approve-1" && record["value"] === "Approve Once") {
              receivedApproval = true;
            }
            yield* ctx.emitAll(
              { type: "message_start", message: { role: "assistant" } },
              {
                type: "message_end",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "Approved and ran." }],
                  stopReason: "stop",
                },
              },
              {
                type: "prompt_result",
                id: promptId,
                agentInvoked: true,
                status: "completed",
                sessionSettled: true,
              },
              { type: "session_settled" },
            );
          }),
      });
      const adapter = yield* makeFakeOmpAdapter(fake);
      return {
        adapter,
        responseFor: () => ({ decision: "accept" as const }),
        assertResponse: () =>
          Effect.sync(() => {
            assert.isTrue(receivedApproval);
          }),
      };
    }),
  turnFailure: () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp({
        onPrompt: (record, ctx) =>
          ctx.emitAll(
            { id: record["id"], type: "response", command: "prompt", success: true },
            { type: "agent_start" },
            {
              type: "prompt_result",
              id: record["id"],
              agentInvoked: true,
              status: "error",
              error: {
                message: "Upstream model returned HTTP 500",
                httpStatus: 500,
                retryable: false,
              },
              sessionSettled: true,
            },
            { type: "session_settled" },
          ),
      });
      const adapter = yield* makeFakeOmpAdapter(fake);
      return { adapter };
    }),
  usageLimitFailure: () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp({
        onPrompt: (record, ctx) =>
          ctx.emitAll(
            { id: record["id"], type: "response", command: "prompt", success: true },
            { type: "agent_start" },
            {
              type: "prompt_result",
              id: record["id"],
              agentInvoked: true,
              status: "error",
              error: {
                message: "Rate limit exceeded; resets at 2027-01-02T01:00:00.000Z",
                httpStatus: 429,
                code: "rate_limit_exceeded",
                retryable: true,
              },
              sessionSettled: true,
            },
            { type: "session_settled" },
          ),
      });
      const adapter = yield* makeFakeOmpAdapter(fake);
      return { adapter };
    }),
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fake = yield* makeFakeOmp({
        onPrompt: (record, ctx) =>
          Effect.gen(function* () {
            yield* ctx.emitAll(
              { id: record["id"], type: "response", command: "prompt", success: true },
              { type: "agent_start" },
              {
                type: "tool_execution_start",
                toolCallId: "tool-crash-1",
                toolName: "bash",
                args: { command: "sleep 10" },
              },
            );
            yield* Deferred.succeed(started, undefined);
          }),
      });
      const adapter = yield* makeFakeOmpAdapter(fake);
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: fake.crashStdout,
      };
    }),
  hungOpen: () =>
    Effect.gen(function* () {
      const hanging = yield* Deferred.make<void>();
      const fake = yield* makeFakeOmp({
        hangGetState: true,
        onGetStateHanging: hanging,
      });
      const adapter = yield* makeFakeOmpAdapter(fake);
      return {
        adapter,
        phase: "ensureThread" as const,
        awaitHanging: Deferred.await(hanging),
        timeoutAdvance: Duration.seconds(35),
      };
    }),
  steerTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let promptId: unknown;
      const fake = yield* makeFakeOmp({
        onPrompt: (record, ctx) =>
          Effect.gen(function* () {
            promptId = record["id"];
            yield* ctx.emitAll(
              { id: record["id"], type: "response", command: "prompt", success: true },
              { type: "agent_start" },
            );
            yield* Deferred.succeed(started, undefined);
          }),
        onSteer: (record, ctx) =>
          ctx.emitAll(
            { id: record["id"], type: "response", command: "steer", success: true },
            { type: "message_start", message: { role: "assistant" } },
            {
              type: "message_end",
              message: {
                role: "assistant",
                content: [{ type: "text", text: `Steered: ${String(record["message"])}` }],
                stopReason: "stop",
              },
            },
            {
              type: "prompt_result",
              id: promptId,
              agentInvoked: true,
              status: "completed",
              sessionSettled: true,
            },
            { type: "session_settled" },
          ),
      });
      const adapter = yield* makeFakeOmpAdapter(fake);
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
      };
    }),
  forkThread: () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp();
      const adapter = yield* makeFakeOmpAdapter(fake);
      return { adapter };
    }),
  rollbackThread: () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeOmp();
      const adapter = yield* makeFakeOmpAdapter(fake);
      return { adapter };
    }),
});
