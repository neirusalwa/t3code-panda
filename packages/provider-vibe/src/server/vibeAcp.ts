import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type {
  AcpAdapterExtensionContext,
  AcpAdapterSubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";

import { vibeAccountPlanLabel, vibeUsageLimits } from "./usageLimits.ts";

/** Mistral Vibe's application error code for rate limits and exhausted Vibe allowance. */
export const MISTRAL_VIBE_RATE_LIMITED = -31001;
/** ACP quota-exceeded error code (schema-v1.36.0 unstable). */
export const ACP_QUOTA_EXCEEDED = -32003;
export const VIBE_ACCOUNT_READ_METHOD = "_account/read";
export const VIBE_SESSION_RETRYING_METHOD = "_session/retrying";

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

const IsoDateTimeWithOffset = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i),
  Schema.makeFilter((value) => {
    const day = value.slice(0, 10);
    return Option.exists(DateTime.make(day), (date) => DateTime.formatIsoDateUtc(date) === day);
  }),
);

// ACP `-32003` uses `resetsAt`; Vibe `-31001` UsageLimitError uses `resetAt`.
const QuotaResetData = Schema.Struct({
  resetsAt: Schema.optional(IsoDateTimeWithOffset),
  resetAt: Schema.optional(IsoDateTimeWithOffset),
});
const decodeQuotaResetData = Schema.decodeUnknownOption(QuotaResetData);

const VibeSessionRetrying = Schema.Struct({
  sessionId: Schema.String,
  category: Schema.Literals(["rate_limited", "server_error", "timed_out", "connection", "unknown"]),
  detail: Schema.String,
});

export function registerVibeAcpExtensions(context: AcpAdapterExtensionContext) {
  return context.runtime.handleExtNotification(
    VIBE_SESSION_RETRYING_METHOD,
    VibeSessionRetrying,
    (notice) =>
      context.reportProviderRetry({
        sessionId: notice.sessionId,
        failure: makeProviderFailure({
          message: notice.detail,
          class:
            notice.category === "rate_limited"
              ? "usage_limit"
              : notice.category === "unknown"
                ? "provider_error"
                : "transport_error",
          retryable: true,
        }),
      }),
  );
}

export function vibePromptFailure(cause: unknown) {
  if (!isAcpRequestError(cause)) {
    return makeProviderFailure({ cause, class: "provider_error" });
  }
  const isUsageLimit =
    cause.code === ACP_QUOTA_EXCEEDED || cause.code === MISTRAL_VIBE_RATE_LIMITED;
  const resetData = isUsageLimit
    ? Option.getOrUndefined(decodeQuotaResetData(cause.data))
    : undefined;
  const resetAt = resetData?.resetsAt ?? resetData?.resetAt ?? null;
  return makeProviderFailure({
    cause,
    message: cause.errorMessage,
    code: String(cause.code),
    class: isUsageLimit ? "usage_limit" : "provider_error",
    resetAt,
  });
}

const RUNTIME_MODE_TO_VIBE_POLICY: Readonly<Record<RuntimeMode, string>> = {
  "approval-required": "ask",
  "auto-accept-edits": "accept-edits",
  auto: "smart-approve",
  "full-access": "auto-approve",
};

const VIBE_POLICY_TO_RUNTIME_MODE: Readonly<Record<string, RuntimeMode>> = {
  ask: "approval-required",
  "accept-edits": "auto-accept-edits",
  "smart-approve": "auto",
  "auto-approve": "full-access",
};

/** Maps T3's runtime mode onto Vibe's native approval policy session mode. */
export function vibeSessionModeForPolicy(
  policy: Pick<ProviderAdapterRuntimePolicy, "runtimeMode">,
): string {
  return RUNTIME_MODE_TO_VIBE_POLICY[policy.runtimeMode];
}

/** Maps a Vibe approval policy session mode ID back to T3's runtime mode ceiling. */
export function vibeRuntimeModeForSessionMode(modeId: string): RuntimeMode | undefined {
  return VIBE_POLICY_TO_RUNTIME_MODE[modeId.trim()];
}

const VibeSubagentMeta = Schema.Struct({
  effect_kind: Schema.optional(Schema.String),
  checkpoint_kind: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.NullOr(Schema.String)),
  task: Schema.optional(Schema.NullOr(Schema.String)),
  child_session_id: Schema.optional(Schema.NullOr(Schema.String)),
  turn_count: Schema.optional(Schema.NullOr(Schema.Number)),
  response: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeVibeSubagentMeta = Schema.decodeUnknownOption(VibeSubagentMeta);

const VibeSubagentPayload = Schema.Struct({
  agent: Schema.optional(Schema.NullOr(Schema.String)),
  task: Schema.optional(Schema.NullOr(Schema.String)),
  child_session_id: Schema.optional(Schema.NullOr(Schema.String)),
  response: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeVibeSubagentPayload = Schema.decodeUnknownOption(VibeSubagentPayload);

function trimmedOrNull(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Projects Vibe subagent tool calls (`kind: "think"` with subagent metadata or
 * output) into T3 subagent lifecycle cards, ignoring Vibe checkpoint frames
 * which also use `kind: "think"` with `checkpoint_kind`.
 */
export function extractVibeSubagentUpdate(
  toolCall: AcpToolCallState,
): AcpAdapterSubagentUpdate | undefined {
  const meta = Option.getOrUndefined(decodeVibeSubagentMeta(toolCall.data.meta));
  if (meta?.checkpoint_kind !== undefined) return undefined;

  const rawInput = Option.getOrUndefined(decodeVibeSubagentPayload(toolCall.data.rawInput));
  const rawOutput = Option.getOrUndefined(decodeVibeSubagentPayload(toolCall.data.rawOutput));

  const isExplicitSubagent = meta?.effect_kind === "subagent";
  const hasSubagentFields =
    trimmedOrNull(meta?.child_session_id) !== null ||
    trimmedOrNull(rawOutput?.child_session_id) !== null ||
    trimmedOrNull(meta?.agent) !== null ||
    trimmedOrNull(rawOutput?.agent) !== null ||
    trimmedOrNull(meta?.task) !== null;
  if (!isExplicitSubagent && !(toolCall.kind === "think" && hasSubagentFields)) {
    return undefined;
  }

  const childSessionId =
    trimmedOrNull(meta?.child_session_id) ?? trimmedOrNull(rawOutput?.child_session_id);
  const agent =
    trimmedOrNull(meta?.agent) ?? trimmedOrNull(rawInput?.agent) ?? trimmedOrNull(rawOutput?.agent);
  const task =
    trimmedOrNull(meta?.task) ?? trimmedOrNull(rawInput?.task) ?? trimmedOrNull(rawOutput?.task);
  const result =
    trimmedOrNull(meta?.response) ??
    trimmedOrNull(rawOutput?.response) ??
    (typeof toolCall.data.rawOutput === "string" ? trimmedOrNull(toolCall.data.rawOutput) : null);
  const status =
    toolCall.status === "failed"
      ? "failed"
      : toolCall.status === "completed"
        ? "completed"
        : "running";

  return {
    nativeTaskId: toolCall.toolCallId,
    childSessionId,
    title: agent ?? trimmedOrNull(toolCall.title),
    prompt: task ?? trimmedOrNull(toolCall.title) ?? "Vibe subagent",
    model: null,
    status,
    result,
  };
}

/**
 * Reads Vibe's `_account/read` extension method for an active session and pushes
 * updated allowance windows onto the provider snapshot. Errors stay non-fatal.
 */
export const refreshVibeAccountUsageLimits = Effect.fn("VibeAcp.refreshAccountUsageLimits")(
  function* (input: {
    readonly runtime: Pick<AcpSessionRuntime.AcpSessionRuntime["Service"], "request">;
    readonly sessionId: string;
    readonly onUsageLimits: ManagedServerProvider["applyUsageLimits"];
  }) {
    const account = yield* input.runtime
      .request(VIBE_ACCOUNT_READ_METHOD, { sessionId: input.sessionId })
      .pipe(Effect.option);
    if (Option.isNone(account)) return;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const limits = vibeUsageLimits(account.value, checkedAt);
    if (limits === undefined) return;
    const authLabel = vibeAccountPlanLabel(account.value);
    yield* input.onUsageLimits({
      checkedAt: limits.checkedAt,
      windows: limits.windows,
      complete: true,
      ...(authLabel === undefined ? {} : { authLabel }),
    });
  },
);
