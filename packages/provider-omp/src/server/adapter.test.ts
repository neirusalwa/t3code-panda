import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ompContinuationIdentity } from "./driver.ts";
import { makeFakeOmp, makeFakeOmpAdapter, OMP_INSTANCE_ID } from "./fakeOmp.testkit.ts";

const layerTest = AdapterHarness.testLayer();

describe("OmpAdapter OMP-native behaviors", () => {
  it.effect(
    "launches rpc-ui with profile, role flags, approval-mode, and scoped T3 MCP plugin dir",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-omp-launch");
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("env-omp-mcp"),
          threadId,
          providerSessionId: "mcp-session-omp",
          providerInstanceId: OMP_INSTANCE_ID,
          endpoint: "http://127.0.0.1:43210/mcp",
          authorizationHeader: "Bearer omp-secret-token",
          browserToolsAvailable: false,
        });

        const fake = yield* makeFakeOmp();
        const adapter = yield* makeFakeOmpAdapter(fake, {
          settingsOverrides: {
            profile: "work",
            modelPreset: "deep",
            smolModel: "stencil/deepseek/deepseek-v4.1-flash",
            slowModel: "stencil/anthropic/claude-fable-5-2",
            planModel: "stencil/anthropic/claude-fable-5-2",
          },
        });

        yield* AdapterHarness.open(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make("session-omp-launch"),
          model: "default",
          runtimeMode: "auto-accept-edits",
          runtimePolicy: {
            workspace: {
              folders: [],
              extraRoots: ["/extra/root-a"],
            },
          },
        });

        const spawn = fake.lastSpawn();
        assert.include(spawn.args, "--mode");
        assert.include(spawn.args, "rpc-ui");
        assert.include(spawn.args, "--no-title");
        assert.include(spawn.args, "--profile=work");
        assert.include(spawn.args, "--preset=deep");
        assert.include(spawn.args, "--smol=stencil/deepseek/deepseek-v4.1-flash");
        assert.include(spawn.args, "--slow=stencil/anthropic/claude-fable-5-2");
        assert.include(spawn.args, "--plan=stencil/anthropic/claude-fable-5-2");
        assert.include(spawn.args, "--approval-mode=write");
        assert.include(spawn.args, "--add-dir=/extra/root-a");
        assert.equal(spawn.env["OMP_PROFILE"], "work");

        const pluginDirIdx = spawn.args.indexOf("--plugin-dir");
        assert.isAbove(pluginDirIdx, -1);
        const pluginDir = spawn.args[pluginDirIdx + 1]!;
        const mcpJson = JSON.parse(yield* fs.readFileString(path.join(pluginDir, "mcp.json"))) as {
          mcpServers: Record<
            string,
            { type: string; url: string; headers: Record<string, string> }
          >;
        };
        assert.deepEqual(mcpJson.mcpServers["t3-code"], {
          type: "http",
          url: "http://127.0.0.1:43210/mcp",
          headers: { Authorization: "Bearer omp-secret-token" },
        });
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "waits for session_settled when prompt_result has sessionSettled=false and tracks subagents",
    () =>
      Effect.gen(function* () {
        const promptHandled = yield* Deferred.make<void>();
        let usageRefreshes = 0;
        const fake = yield* makeFakeOmp({
          onPrompt: (record, ctx) =>
            Effect.gen(function* () {
              yield* ctx.emitAll(
                { id: record["id"], type: "response", command: "prompt", success: true },
                { type: "agent_start" },
                {
                  type: "tool_execution_start",
                  toolCallId: "task-call-1",
                  toolName: "task",
                  args: { agent: "researcher", description: "Inspect code" },
                },
                {
                  type: "subagent_lifecycle",
                  subagentId: "OmpWorker1",
                  agent: "researcher",
                  task: "Inspect code",
                  model: "stencil/deepseek/deepseek-v4.1-flash",
                  status: "running",
                },
                {
                  type: "tool_execution_end",
                  toolCallId: "task-call-1",
                  toolName: "task",
                  result: {
                    content: [{ type: "text", text: "Started agent://OmpWorker1" }],
                    details: { subagentId: "OmpWorker1" },
                  },
                },
                {
                  type: "agent_end",
                  messages: [],
                  isTerminal: false,
                  yielded: true,
                  awaitingAsyncWork: true,
                },
                {
                  type: "prompt_result",
                  id: record["id"],
                  agentInvoked: true,
                  status: "completed",
                  sessionSettled: false,
                },
              );
              yield* Deferred.succeed(promptHandled, undefined);
            }),
        });
        const adapter = yield* makeFakeOmpAdapter(fake, {
          onUsageLimits: () =>
            Effect.sync(() => {
              usageRefreshes += 1;
            }),
        });
        const harness = yield* AdapterHarness.open(adapter, { model: "default" });
        const thread = yield* harness.ensureThread();
        const turn = yield* thread.startTurn("Run background research");
        yield* Deferred.await(promptHandled);

        // Turn must still be open until session_settled arrives.
        assert.isEmpty(harness.terminals());

        // Stop subagent forwards cancel_subagent cleanly.
        yield* (
          harness.session.stopSubagent?.({
            providerThread: thread.currentProviderThread(),
            nativeTaskId: "OmpWorker1",
          }) ?? Effect.void
        );
        assert.isTrue(
          fake.requestsOf("cancel_subagent").some((req) => req["subagentId"] === "OmpWorker1"),
        );

        yield* fake.emitAll(
          {
            type: "subagent_lifecycle",
            subagentId: "OmpWorker1",
            status: "completed",
            result: "Found 3 files",
          },
          { type: "message_start", message: { role: "assistant" } },
          {
            type: "message_end",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "All subagents finished." }],
              usage: { input: 200, output: 80, cacheRead: 50, cacheWrite: 0, totalTokens: 330 },
              stopReason: "stop",
            },
          },
          { type: "session_settled" },
        );

        const terminal = yield* turn.awaitTerminal();
        assert.equal(terminal.status, "completed");
        assert.isTrue(harness.subagents().some((s) => s.status === "completed"));
        const finalTurn = harness.providerTurns().at(-1);
        assert.equal(finalTurn?.tokenUsage?.usedTokens, 120);
        assert.equal(finalTurn?.tokenUsage?.maxTokens, 200_000);
        yield* Effect.yieldNow;
        assert.isAtLeast(usageRefreshes, 1);
        yield* harness.assertCanonicalInvariants();
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("round-trips structured ask dialog and allows declining approvals cleanly", () =>
    Effect.gen(function* () {
      let promptId: unknown;
      let askReply: Record<string, unknown> | undefined;
      const fake = yield* makeFakeOmp({
        onPrompt: (record, ctx) =>
          Effect.gen(function* () {
            promptId = record["id"];
            yield* ctx.emitAll(
              { id: record["id"], type: "response", command: "prompt", success: true },
              { type: "agent_start" },
              {
                type: "extension_ui_request",
                id: "ask-1",
                method: "ask",
                questions: [
                  {
                    id: "db",
                    question: "Which database?",
                    options: [{ label: "Postgres" }, { label: "SQLite" }],
                  },
                ],
              },
            );
          }),
        onUiResponse: (record, ctx) =>
          Effect.gen(function* () {
            if (record["id"] === "ask-1") {
              askReply = record;
              yield* ctx.emit({
                type: "extension_ui_request",
                id: "confirm-1",
                method: "confirm",
                title: "Delete file?",
                message: "Confirm delete",
              });
              return;
            }
            yield* ctx.emitAll(
              { type: "message_start", message: { role: "assistant" } },
              {
                type: "message_end",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "Declined delete as requested." }],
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
      const harness = yield* AdapterHarness.open(adapter, { model: "default" });
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Ask and confirm");

      const askReq = yield* turn.awaitRequest((req) => req.kind === "user_input");
      yield* turn.respond({ requestId: askReq.id, answers: { db: "SQLite" } });

      const confirmReq = yield* turn.awaitRequest((req) => req.kind === "command");
      yield* turn.respond({ requestId: confirmReq.id, decision: "decline" });

      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "completed");
      assert.deepEqual(askReply?.["answers"], [
        { id: "db", selectedOptions: [], customInput: "SQLite" },
      ]);
      const confirmWire = fake
        .requestsOf("extension_ui_response")
        .find((r) => r["id"] === "confirm-1");
      assert.equal(confirmWire?.["confirmed"], false);
      yield* harness.assertCanonicalInvariants();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it("scopes continuation groupKey by OMP profile for multi-instance isolation", () => {
    const workA = ompContinuationIdentity({
      instanceId: ProviderInstanceId.make("omp-1"),
      profile: "work",
    });
    const personal = ompContinuationIdentity({
      instanceId: ProviderInstanceId.make("omp-2"),
      profile: "personal",
    });
    const defaultInst = ompContinuationIdentity({
      instanceId: ProviderInstanceId.make("omp-3"),
      profile: undefined,
    });
    assert.equal(workA.continuationKey, "omp:profile:work");
    assert.equal(personal.continuationKey, "omp:profile:personal");
    assert.notEqual(workA.continuationKey, personal.continuationKey);
    assert.equal(defaultInst.continuationKey, "omp:instance:omp-3");
  });
});
