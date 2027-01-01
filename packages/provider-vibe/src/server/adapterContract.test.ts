import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  acpRequestError,
  defaultAcpInitializeResult,
  makeAcpContractDriver,
  makeFakeAcpRuntime,
} from "@t3tools/provider-acp/testing";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { VibeSettings } from "../settings.ts";
import { makeVibeAdapter, VIBE_PROVIDER } from "./adapter.ts";
import {
  MISTRAL_VIBE_RATE_LIMITED,
  VIBE_ACCOUNT_READ_METHOD,
  VIBE_SESSION_RETRYING_METHOD,
} from "./vibeAcp.ts";

const FIXTURE_SETTINGS = Schema.decodeSync(VibeSettings)({ enabled: true });

const VIBE_INITIALIZE_RESULT = defaultAcpInitializeResult({
  agentCapabilities: {
    loadSession: true,
    mcpCapabilities: { http: true, sse: false },
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: {
      close: {},
      delete: {},
      list: {},
      fork: {},
      resume: {},
    },
  },
  agentInfo: { name: "@mistralai/mistral-vibe", title: "Mistral Vibe", version: "3.2.9" },
});

const VIBE_MODES = {
  currentModeId: "accept-edits",
  availableModes: [
    { id: "ask", name: "Ask" },
    { id: "accept-edits", name: "Accept Edits" },
    { id: "smart-approve", name: "Smart Approve" },
    { id: "auto-approve", name: "Auto Approve" },
  ],
};

const baseContractDriver = makeAcpContractDriver({
  driver: VIBE_PROVIDER,
  defaultModel: "mistral-large-4-0",
  runtimeDefaults: {
    initializeResult: VIBE_INITIALIZE_RESULT,
    modes: VIBE_MODES,
  },
  makeAdapter: ({ attach }) =>
    Effect.gen(function* () {
      const selfInvocation = yield* resolveSelfInvocation();
      return yield* makeVibeAdapter({
        instanceId: ProviderInstanceId.make("vibe-contract"),
        settings: FIXTURE_SETTINGS,
        environment: {},
        selfInvocation,
        makeRuntime: (input) => Effect.succeed(attach(input)),
      });
    }),
});

AdapterContract.suite("VibeAdapter", {
  ...baseContractDriver,
  symlinkedWorkspace: HostProcess.Platform.defaultValue() !== "win32",
  usageLimitFailure: (ctx) =>
    Effect.gen(function* () {
      const fake = yield* makeFakeAcpRuntime({
        initializeResult: VIBE_INITIALIZE_RESULT,
        modes: VIBE_MODES,
        onPrompt: () =>
          Effect.fail(
            acpRequestError({
              code: MISTRAL_VIBE_RATE_LIMITED,
              message: "You're out of Vibe allowance.",
              data: { reason: "usage_limit", resetAt: "2027-02-01T00:00:00+00:00" },
            }),
          ),
      });
      const selfInvocation = yield* resolveSelfInvocation();
      const adapter = yield* makeVibeAdapter({
        instanceId: ProviderInstanceId.make("vibe-contract-limit"),
        settings: FIXTURE_SETTINGS,
        environment: {},
        selfInvocation,
        makeRuntime: (input) => Effect.succeed(fake.attach(input)),
      });
      return { adapter, openOptions: { cwd: ctx.cwd, model: ctx.model } };
    }),
});

describe("VibeAdapter integration behaviors", () => {
  it.effect(
    "refreshes _account/read usage limits on session open & turn completion, projects subagents, and maps runtime mode to Vibe policy",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vibe-adapter-" });
        const selfInvocation = yield* resolveSelfInvocation();
        const usageReports: Array<ProviderUsageLimitsReport> = [];
        const twoReportsArrived = yield* Deferred.make<void>();

        const fake = yield* makeFakeAcpRuntime({
          sessionId: "vibe-sess-1",
          initializeResult: VIBE_INITIALIZE_RESULT,
          modes: VIBE_MODES,
          onRequest: (method) =>
            method === VIBE_ACCOUNT_READ_METHOD
              ? Effect.succeed({
                  status: "ready",
                  plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" },
                  budget: {
                    usagePercentage: usageReports.length === 0 ? 20 : 25,
                    resetAt: "2027-02-01T00:00:00Z",
                    paygEnabled: false,
                    windows: [{ name: "week", usagePercentage: 10 }],
                  },
                })
              : Effect.succeed({}),
          onPrompt: Effect.fn("VibeAdapterTest.onPrompt")(
            function* (_payload, _promptOptions, controller) {
              yield* controller.emitExtNotification(VIBE_SESSION_RETRYING_METHOD, {
                sessionId: controller.sessionId,
                category: "rate_limited",
                detail: "Backing off 1s",
              });
              yield* controller.emitSessionUpdate({
                sessionUpdate: "tool_call",
                toolCallId: "sub-call-1",
                title: "Search tests",
                kind: "think",
                status: "in_progress",
                _meta: {
                  effect_kind: "subagent",
                  agent: "explore",
                  task: "Search tests",
                  child_session_id: "vibe-child-1",
                },
              });
              yield* controller.emitSessionUpdate({
                sessionUpdate: "tool_call_update",
                toolCallId: "sub-call-1",
                kind: "think",
                status: "completed",
                _meta: {
                  effect_kind: "subagent",
                  agent: "explore",
                  task: "Search tests",
                  child_session_id: "vibe-child-1",
                  response: "All green",
                },
              });
              yield* controller.emitText("Done.");
              return { stopReason: "end_turn" as const };
            },
          ),
        });

        const adapter = yield* makeVibeAdapter({
          instanceId: ProviderInstanceId.make("vibe-integration"),
          settings: FIXTURE_SETTINGS,
          environment: {},
          selfInvocation,
          onUsageLimits: (report) =>
            Effect.gen(function* () {
              usageReports.push(report);
              if (usageReports.length >= 2) {
                yield* Deferred.succeed(twoReportsArrived, undefined);
              }
            }),
          makeRuntime: (input) => Effect.succeed(fake.attach(input)),
        });

        const harness = yield* AdapterHarness.open(adapter, {
          cwd,
          model: "mistral-large-4-0",
          runtimeMode: "auto",
        });
        const thread = yield* harness.ensureThread();
        const { terminal } = yield* thread.turn("Run check");
        assert.strictEqual(terminal.status, "completed");

        yield* Deferred.await(twoReportsArrived);

        assert.include(fake.controller.modeWrites(), "smart-approve");
        assert.strictEqual(usageReports.length, 2);
        assert.strictEqual(usageReports[0]?.authLabel, "Pro");
        assert.strictEqual(usageReports[1]?.windows[1]?.usedPercent, 25);

        const events = harness.events();
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.status === "completed" &&
              event.subagent.result === "All green",
          ),
        );
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "error" &&
              event.turnItem.failure.class === "usage_limit",
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
  );
});
