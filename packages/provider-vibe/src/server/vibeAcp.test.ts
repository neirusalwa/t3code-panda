import { assert, describe, it } from "@effect/vitest";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import { acpRequestError, makeFakeAcpRuntime } from "@t3tools/provider-acp/testing";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import * as Effect from "effect/Effect";

import {
  ACP_QUOTA_EXCEEDED,
  extractVibeSubagentUpdate,
  MISTRAL_VIBE_RATE_LIMITED,
  refreshVibeAccountUsageLimits,
  registerVibeAcpExtensions,
  VIBE_ACCOUNT_READ_METHOD,
  VIBE_SESSION_RETRYING_METHOD,
  vibePromptFailure,
  vibeRuntimeModeForSessionMode,
  vibeSessionModeForPolicy,
} from "./vibeAcp.ts";

function makeToolCall(overrides: Partial<AcpToolCallState> = {}): AcpToolCallState {
  return {
    toolCallId: "tc-1",
    kind: "think",
    title: "Explore codebase",
    status: "inProgress",
    data: {},
    ...overrides,
  };
}

describe("vibeAcp", () => {
  it("classifies Mistral Vibe -31001 and ACP -32003 errors as usage_limit with resetAt", () => {
    const vibeLimit = vibePromptFailure(
      acpRequestError({
        code: MISTRAL_VIBE_RATE_LIMITED,
        message: "You're out of Vibe allowance.",
        data: { reason: "usage_limit", resetAt: "2027-02-01T00:00:00+00:00" },
      }),
    );
    assert.strictEqual(vibeLimit.class, "usage_limit");
    assert.strictEqual(vibeLimit.code, "-31001");
    assert.strictEqual(vibeLimit.resetAt, "2027-02-01T00:00:00.000Z");

    const acpQuota = vibePromptFailure(
      acpRequestError({
        code: ACP_QUOTA_EXCEEDED,
        message: "Quota exceeded",
        data: { resetsAt: "2027-03-01T00:00:00Z" },
      }),
    );
    assert.strictEqual(acpQuota.class, "usage_limit");
    assert.strictEqual(acpQuota.resetAt, "2027-03-01T00:00:00.000Z");

    const bogusDate = vibePromptFailure(
      acpRequestError({
        code: ACP_QUOTA_EXCEEDED,
        message: "Quota exceeded",
        data: { resetsAt: "2027-02-30T00:00:00Z" },
      }),
    );
    assert.strictEqual(bogusDate.class, "usage_limit");
    assert.isUndefined(bogusDate.resetAt);

    const generic = vibePromptFailure(acpRequestError({ code: -32603, message: "Internal error" }));
    assert.strictEqual(generic.class, "provider_error");
    assert.isUndefined(generic.resetAt);
  });

  it("maps all four Vibe approval policies bijectively and rejects unknown modes", () => {
    const pairs = [
      ["approval-required", "ask"],
      ["auto-accept-edits", "accept-edits"],
      ["auto", "smart-approve"],
      ["full-access", "auto-approve"],
    ] as const;

    for (const [runtimeMode, policyMode] of pairs) {
      assert.strictEqual(vibeSessionModeForPolicy({ runtimeMode }), policyMode);
      assert.strictEqual(vibeRuntimeModeForSessionMode(policyMode), runtimeMode);
    }

    assert.isUndefined(vibeRuntimeModeForSessionMode("plan"));
    assert.isUndefined(vibeRuntimeModeForSessionMode(""));
  });

  it("extracts subagent lifecycle updates while ignoring checkpoint think frames", () => {
    const running = extractVibeSubagentUpdate(
      makeToolCall({
        toolCallId: "sub-1",
        status: "inProgress",
        data: {
          meta: {
            effect_kind: "subagent",
            agent: "explore",
            task: "Find all ACP adapters",
            child_session_id: "child-sess-9",
          },
        },
      }),
    );
    assert.deepEqual(running, {
      nativeTaskId: "sub-1",
      childSessionId: "child-sess-9",
      title: "explore",
      prompt: "Find all ACP adapters",
      model: null,
      status: "running",
      result: null,
    });

    const completed = extractVibeSubagentUpdate(
      makeToolCall({
        toolCallId: "sub-1",
        status: "completed",
        data: {
          meta: {
            effect_kind: "subagent",
            agent: "explore",
            task: "Find all ACP adapters",
            child_session_id: "child-sess-9",
            turn_count: 3,
            response: "Found 4 adapters.",
          },
          rawOutput: {
            response: "Found 4 adapters.",
            turns_used: 3,
            completed: true,
          },
        },
      }),
    );
    assert.strictEqual(completed?.status, "completed");
    assert.strictEqual(completed?.result, "Found 4 adapters.");

    const checkpoint = extractVibeSubagentUpdate(
      makeToolCall({
        toolCallId: "cp-1",
        kind: "think",
        status: "completed",
        data: { meta: { checkpoint_kind: "compaction" } },
      }),
    );
    assert.isUndefined(checkpoint);
  });

  it.effect("forwards _session/retrying notifications as typed provider retries", () =>
    Effect.gen(function* () {
      const { runtime, controller } = yield* makeFakeAcpRuntime();
      const retries: Array<{ readonly sessionId: string; readonly failureClass: string }> = [];

      yield* registerVibeAcpExtensions({
        runtime,
        reportProviderRetry: (notice) =>
          Effect.sync(() => {
            retries.push({ sessionId: notice.sessionId, failureClass: notice.failure.class });
          }),
        finishSubagent: () => Effect.void,
        markSessionCompacted: () => Effect.void,
        reportForegroundWork: () => Effect.void,
      });

      yield* controller.emitExtNotification(VIBE_SESSION_RETRYING_METHOD, {
        sessionId: "sess-1",
        category: "rate_limited",
        detail: "Retrying after 429",
      });
      yield* controller.emitExtNotification(VIBE_SESSION_RETRYING_METHOD, {
        sessionId: "sess-1",
        category: "timed_out",
        detail: "Gateway timeout",
      });
      yield* controller.emitExtNotification(VIBE_SESSION_RETRYING_METHOD, {
        sessionId: "sess-1",
        category: "unknown",
        detail: "Unexpected error",
      });

      assert.deepEqual(retries, [
        { sessionId: "sess-1", failureClass: "usage_limit" },
        { sessionId: "sess-1", failureClass: "transport_error" },
        { sessionId: "sess-1", failureClass: "provider_error" },
      ]);
    }),
  );

  it.effect("reads _account/read and publishes usage limits + plan label", () =>
    Effect.gen(function* () {
      const reports: Array<ProviderUsageLimitsReport> = [];
      const { runtime, controller } = yield* makeFakeAcpRuntime({
        onRequest: (method) =>
          method === VIBE_ACCOUNT_READ_METHOD
            ? Effect.succeed({
                status: "ready",
                plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" },
                budget: {
                  usagePercentage: 33,
                  resetAt: "2027-02-01T00:00:00Z",
                  paygEnabled: true,
                  windows: [{ name: "week", usagePercentage: 12 }],
                },
              })
            : Effect.succeed({}),
      });

      yield* refreshVibeAccountUsageLimits({
        runtime,
        sessionId: "sess-42",
        onUsageLimits: (report) =>
          Effect.sync(() => {
            reports.push(report);
          }),
      });

      assert.deepEqual(controller.requests(), [
        { method: VIBE_ACCOUNT_READ_METHOD, payload: { sessionId: "sess-42" } },
      ]);
      assert.strictEqual(reports.length, 1);
      assert.strictEqual(reports[0]?.authLabel, "Pro");
      assert.strictEqual(reports[0]?.complete, true);
      assert.strictEqual(reports[0]?.windows.length, 2);
      assert.strictEqual(reports[0]?.windows[0]?.id, "weekly");
      assert.strictEqual(reports[0]?.windows[1]?.id, "monthly");
      assert.strictEqual(reports[0]?.windows[1]?.overageAllowed, true);
    }),
  );
});
