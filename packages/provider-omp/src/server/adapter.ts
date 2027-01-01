import * as NodeUtil from "node:util";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2ProviderRef,
  OrchestrationV2ProviderRetry,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  AgentScope,
  createScopeStopper,
  exitSignalFromCause,
  trackAgentProcess,
} from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { commandDescription } from "@t3tools/shared/toolActivity";
import { readToolOutputImage } from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { OmpSettings } from "../settings.ts";
import { OmpProviderCapabilities } from "./capabilities.ts";
import { parseOmpCompactCommand } from "./commands.ts";
import { buildOmpRpcLaunch, materializeOmpMcpPluginDir, resolveOmpLaunchArgs } from "./launch.ts";
import { isOmpThinkingLevel } from "./modelCapabilities.ts";
import {
  makeOmpRpcConnection,
  ompRecordBoolean as recordBoolean,
  ompRecordField as recordField,
  ompRecordNumber as recordNumber,
  ompRecordString as recordString,
  resolveOmpModelSlug,
  type OmpRpcConnection,
  type OmpRpcRecord,
} from "./rpc.ts";

export const OMP_PROVIDER = ProviderDriverKind.make("omp");
const OMP_INHERIT_MODEL_SLUG = "default";
const STREAM_FLUSH_MS = 50;
const OMP_REQUEST_TIMEOUT_MS = 15_000;
const OMP_SESSION_TIMEOUT_MS = 30_000;
const OMP_TURN_START_ABORT_WAIT_MS = 3_000;
const MAX_EXTENSION_STATUSES = 32;
const MAX_EXTENSION_STATUS_KEY_LENGTH = 256;
const MAX_EXTENSION_STATUS_TEXT_LENGTH = 4_096;
const MAX_STRUCTURED_TOOL_OUTPUT_BYTES = 64 * 1024;
const OMP_FILE_CHANGE_TOOLS = new Set(["edit", "write", "ast_edit"]);
const USAGE_LIMIT_PATTERN =
  /\b(?:rate[- ]?limit(?:ed|s)?|usage[- ]?limit|quota(?:_exceeded|\s+exceeded|\s+reached)?|insufficient_quota|too many requests|429)\b/iu;
const ISO_TIMESTAMP_PATTERN =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/u;

export interface OmpAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: OmpSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly onUsageLimits?: () => Effect.Effect<void>;
}

interface OmpStreamItemState {
  readonly nativeItemId: string;
  readonly kind: "assistant_message" | "reasoning";
  text: string;
  completed: boolean;
  flushScheduled: boolean;
  published: boolean;
  readonly startedAt: DateTime.Utc;
}

interface OmpCompactionState {
  readonly nativeItemId: string;
  readonly startedAt: DateTime.Utc;
}

interface OmpProviderRetryState {
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinal: number;
}

type OmpMessageTokenUsage = Pick<
  OrchestrationV2ProviderTurnTokenUsage,
  "inputTokens" | "cachedInputTokens" | "outputTokens"
>;

interface OpenOmpSubagent {
  readonly subagentId: string;
  readonly parentToolCallId: string | undefined;
  readonly title: string;
  readonly prompt: string;
  readonly model: string | null;
  readonly startedAt: DateTime.Utc;
  status: OrchestrationV2Subagent["status"];
}

interface ActiveOmpTurn {
  readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinals: Map<string, number>;
  nextItemOrdinal: number;
  messageOrdinal: number;
  readonly streamItems: Map<string, OmpStreamItemState>;
  readonly toolArgs: Map<string, unknown>;
  readonly toolStartedAt: Map<string, DateTime.Utc>;
  readonly openTools: Map<string, string>;
  readonly openSubagents: Map<string, OpenOmpSubagent>;
  readonly commandOutputBytes: Map<string, number>;
  readonly turnStartedDeferred: Deferred.Deferred<void>;
  turnStarted: boolean;
  promptRequestId: string | null;
  awaitingSessionSettled: boolean;
  interrupted: boolean;
  nativeAborted: boolean;
  lastLiveUsedTokens: number | null;
  lastMessageUsage: OmpMessageTokenUsage | undefined;
  readonly usage: {
    messages: number;
    counted: number;
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
  };
  usedSubagents: boolean;
  activeCompaction: OmpCompactionState | null;
  activeProviderRetry: OmpProviderRetryState | null;
  failure: OrchestrationV2ProviderFailure | null;
  readonly unreadSteers: Array<MessageId>;
  reportedModel?: string;
}

interface PendingOmpPrompt {
  readonly nativeRequestId: string;
  readonly method: "select" | "confirm" | "input" | "editor" | "ask";
  readonly isApprovalSelect: boolean;
  readonly options: ReadonlyArray<string>;
  readonly askQuestions: ReadonlyArray<{ readonly id: string; readonly multi: boolean }>;
  readonly questionId: string;
  readonly approvalKey: string;
  runtimeRequest: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly turnItem: OrchestrationV2TurnItem;
}

interface OmpThreadState {
  providerThread: OrchestrationV2ProviderThread;
  activeTurn: ActiveOmpTurn | null;
}

function providerRef(
  nativeId: string,
  strength: "strong" | "weak" = "strong",
): OrchestrationV2ProviderRef {
  return { driver: OMP_PROVIDER, nativeId, strength };
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === "string" ? content : "";
  }
  return content
    .map((block) =>
      recordField(block, "type") === "text" ? (recordString(block, "text") ?? "") : "",
    )
    .join("");
}

function isBoundedStructuredToolValue(value: unknown): boolean {
  let bytes = MAX_STRUCTURED_TOOL_OUTPUT_BYTES;
  let nodes = 4_096;
  const visit = (entry: unknown, depth: number): boolean => {
    if (depth > 32 || --nodes < 0 || bytes < 0) return false;
    if (Array.isArray(entry)) {
      bytes -= 2 + entry.length;
      return entry.every((item) => visit(item, depth + 1));
    }
    if (Predicate.isObject(entry)) {
      bytes -= 2;
      for (const key in entry) {
        if (!Object.hasOwn(entry, key)) continue;
        if (key.length > bytes) return false;
        bytes -= Buffer.byteLength(JSON.stringify(key), "utf8") + 2;
        if (!visit(entry[key], depth + 1)) return false;
      }
      return bytes >= 0;
    }
    if (typeof entry === "string" && entry.length > bytes) return false;
    bytes -= Buffer.byteLength(JSON.stringify(entry) ?? "null", "utf8");
    return bytes >= 0;
  };
  return visit(value, 0);
}

function ompToolOutput(result: unknown, toolName: string): unknown {
  const rawContent = recordField(result, "content");
  const content = Array.isArray(rawContent)
    ? rawContent
    : typeof rawContent === "string"
      ? [{ type: "text", text: rawContent }]
      : [];
  let structured = recordField(result, "structuredContent");
  const details = recordField(result, "details");
  const isMcpResult =
    toolName.startsWith("mcp__") &&
    recordString(details, "server") !== undefined &&
    recordString(details, "tool") !== undefined &&
    Array.isArray(recordField(structured, "content"));
  if (isMcpResult) {
    structured = recordField(structured, "structuredContent");
  }
  if (typeof structured === "string" && structured === contentText(content)) {
    structured = undefined;
  }
  if (toolName === "read" && Predicate.isObject(structured)) {
    const image = readToolOutputImage(structured);
    const note =
      recordString(
        content.find((block) => recordField(block, "type") === "text"),
        "text",
      ) ?? "";
    if (
      image !== null &&
      Object.keys(structured).every((key) => ["type", "data", "mimeType", "note"].includes(key)) &&
      recordString(structured, "note") === note &&
      content.some((block) => {
        const match = readToolOutputImage(block);
        return match !== null && match.mimeType === image.mimeType && match.data === image.data;
      })
    ) {
      structured = undefined;
    }
  }
  if (structured !== undefined && !isBoundedStructuredToolValue(structured)) {
    return {
      content: [
        ...content,
        {
          type: "text",
          text: "Structured output omitted because it exceeds the stored result limit.",
        },
      ],
    };
  }
  if (
    !isMcpResult &&
    structured === undefined &&
    content.every((block) => recordField(block, "type") === "text")
  ) {
    const text = contentText(content);
    return text.length > 0 ? text : undefined;
  }
  return {
    content,
    ...(structured === undefined ? {} : { structuredContent: structured }),
  };
}

function nonNegativeInteger(input: unknown, key: string): number | undefined {
  const value = recordNumber(input, key);
  return value === undefined ? undefined : Math.max(0, Math.trunc(value));
}

function ompMessageTokenUsage(usage: unknown): OmpMessageTokenUsage {
  const uncachedInputTokens = nonNegativeInteger(usage, "input");
  const cachedInputTokens = nonNegativeInteger(usage, "cacheRead");
  const outputTokens = nonNegativeInteger(usage, "output");
  return {
    ...(uncachedInputTokens === undefined
      ? {}
      : {
          inputTokens:
            uncachedInputTokens +
            (cachedInputTokens ?? 0) +
            (nonNegativeInteger(usage, "cacheWrite") ?? 0),
        }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
  };
}

export function classifyOmpFailure(input: {
  readonly message: string;
  readonly httpStatus?: number | undefined;
  readonly code?: string | undefined;
  readonly retryable?: boolean | undefined;
}): OrchestrationV2ProviderFailure {
  const codeLower = input.code?.toLowerCase();
  const isUsageLimit =
    input.httpStatus === 429 ||
    codeLower === "rate_limit_exceeded" ||
    codeLower === "usage_limit" ||
    codeLower === "quota_exceeded" ||
    codeLower === "insufficient_quota" ||
    USAGE_LIMIT_PATTERN.test(input.message);
  const failureClass: OrchestrationV2ProviderFailureClass = isUsageLimit
    ? "usage_limit"
    : input.httpStatus === 401 || input.httpStatus === 403
      ? "permission_error"
      : "provider_error";
  const resetAt = isUsageLimit ? ISO_TIMESTAMP_PATTERN.exec(input.message)?.[0] : undefined;
  return makeProviderFailure({
    message: input.message || "OMP provider turn failed.",
    class: failureClass,
    code: input.code ?? (input.httpStatus !== undefined ? `http_${input.httpStatus}` : null),
    retryable: input.retryable ?? isUsageLimit,
    ...(resetAt === undefined ? {} : { resetAt }),
  });
}

function mapOmpSubagentStatus(rawStatus: string | undefined): OrchestrationV2Subagent["status"] {
  switch (rawStatus?.toLowerCase()) {
    case "queued":
    case "pending":
      return "pending";
    case "running":
    case "active":
    case "started":
      return "running";
    case "paused":
    case "waiting":
      return "waiting";
    case "completed":
    case "complete":
    case "done":
    case "succeeded":
      return "completed";
    case "aborted":
    case "cancelled":
    case "canceled":
    case "stopped":
      return "interrupted";
    case "failed":
    case "error":
      return "failed";
    default:
      return "running";
  }
}

function ompApprovalRequestKind(title: string): "command" | "file-change" {
  const lower = title.toLowerCase();
  for (const tool of OMP_FILE_CHANGE_TOOLS) {
    if (lower.includes(tool)) return "file-change";
  }
  return "command";
}

function pickApprovalSelectOption(
  options: ReadonlyArray<string>,
  decision: ProviderApprovalDecision | undefined,
): OmpRpcRecord {
  if (decision === "acceptForSession") {
    const sessionOption = options.find((option) => /always|session|directory/i.test(option));
    const allowOption =
      sessionOption ?? options.find((option) => /^approve|allow|yes/i.test(option)) ?? options[0];
    return allowOption === undefined ? { cancelled: true } : { value: allowOption };
  }
  if (decision === "accept") {
    const allowOption =
      options.find((option) => /^approve once$/i.test(option)) ??
      options.find((option) => /^approve|allow|yes/i.test(option)) ??
      options[0];
    return allowOption === undefined ? { cancelled: true } : { value: allowOption };
  }
  if (decision === "decline") {
    const denyOption = options.find((option) => /^deny|reject|decline|no$/i.test(option));
    return denyOption === undefined ? { cancelled: true } : { value: denyOption };
  }
  return { cancelled: true };
}

function ompUiResponse(
  pending: PendingOmpPrompt,
  decision: ProviderApprovalDecision | undefined,
  answers: ProviderUserInputAnswers | undefined,
): OmpRpcRecord {
  if (pending.method === "confirm") {
    if (decision === "accept" || decision === "acceptForSession") return { confirmed: true };
    if (decision === "decline") return { confirmed: false };
    return { cancelled: true };
  }
  if (pending.isApprovalSelect) {
    return pickApprovalSelectOption(pending.options, decision);
  }
  if (pending.method === "ask") {
    if (answers === undefined) return { cancelled: true };
    const formatted = pending.askQuestions.map((question) => {
      const raw = answers[question.id];
      if (Array.isArray(raw)) {
        const selected = raw.filter((item): item is string => typeof item === "string");
        return { id: question.id, selectedOptions: selected };
      }
      if (typeof raw === "string") {
        const trimmed = raw.trim();
        return trimmed.length === 0
          ? { id: question.id, selectedOptions: [] }
          : { id: question.id, selectedOptions: [], customInput: trimmed };
      }
      return { id: question.id, selectedOptions: [] };
    });
    return { answers: formatted };
  }
  const answer = answers?.[pending.questionId];
  if (typeof answer === "string") return { value: answer };
  return { cancelled: true };
}

function ompQuestion(
  questionId: string,
  method: "select" | "input" | "editor",
  title: string,
  event: OmpRpcRecord,
): OrchestrationV2UserInputQuestion {
  const optionDetails = Array.isArray(event["optionDetails"]) ? event["optionDetails"] : [];
  const options =
    method === "select" && Array.isArray(event["options"])
      ? event["options"]
          .filter((option): option is string => typeof option === "string")
          .map((option, index) => ({
            label: option || "Empty value",
            description:
              recordString(optionDetails[index], "description") ?? (option || "Empty value"),
            value: option,
          }))
      : method === "editor"
        ? []
        : [
            {
              label: "Submit empty value",
              description: "Send an empty string to OMP.",
              value: "",
            },
          ];
  const detail = [recordString(event, "message"), recordString(event, "placeholder")].find(
    (text) => text !== undefined && text.trim().length > 0,
  );
  const questionTitle = title.trim() ? title : "Question";
  return {
    id: questionId,
    header: detail === undefined ? "Question" : questionTitle,
    question: detail ?? questionTitle,
    ...(method === "editor" ? { initialAnswer: recordString(event, "prefill") ?? "" } : {}),
    options,
  };
}

function parseOmpAskQuestions(event: OmpRpcRecord): {
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly meta: ReadonlyArray<{ readonly id: string; readonly multi: boolean }>;
} {
  const rawQuestions = recordField(event, "questions");
  if (!Array.isArray(rawQuestions)) return { questions: [], meta: [] };
  const questions: Array<OrchestrationV2UserInputQuestion> = [];
  const meta: Array<{ readonly id: string; readonly multi: boolean }> = [];
  for (const [index, entry] of rawQuestions.entries()) {
    const id = recordString(entry, "id") ?? `q-${index}`;
    const text = recordString(entry, "question")?.trim() || "Question";
    const header = recordString(entry, "header")?.trim() || "Question";
    const multi = recordBoolean(entry, "multi") === true;
    const rawOptions = recordField(entry, "options");
    const options = Array.isArray(rawOptions)
      ? rawOptions
          .map((opt) => {
            const label = recordString(opt, "label")?.trim();
            if (!label) return undefined;
            return {
              label,
              description: recordString(opt, "description")?.trim() || label,
              value: label,
            };
          })
          .filter(Predicate.isNotUndefined)
      : [];
    questions.push({
      id,
      header,
      question: text,
      ...(multi ? { multiSelect: true } : {}),
      options,
    });
    meta.push({ id, multi });
  }
  return { questions, meta };
}

function extractAgentUri(value: unknown): string | undefined {
  if (typeof value === "string") {
    const match = /\bagent:\/\/([^\s"'`<>]+)/u.exec(value);
    return match?.[1];
  }
  return undefined;
}

export const makeOmpAdapter = Effect.fn("makeOmpAdapter")(function* (options: OmpAdapterOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;

  const protocolError = (
    detail: string,
    reason?: ProviderAdapter.ProviderAdapterFailureReason,
    payload?: unknown,
  ) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: OMP_PROVIDER,
      detail,
      ...(reason === undefined ? {} : { reason }),
      ...(payload === undefined ? {} : { payload }),
    });

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: options.instanceId,
    driver: OMP_PROVIDER,
    getCapabilities: Effect.fn("OmpAdapter.getCapabilities")(function () {
      return Effect.succeed(OmpProviderCapabilities);
    }),
    planSelectionTransition: Effect.fn("OmpAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("OmpAdapter.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterOpenSessionInput,
    ) {
      if (input.runtimePolicy.interactionMode === "plan") {
        return yield* protocolError("OMP does not support dedicated Plan mode");
      }
      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? host.paths.cwd;
      const resolvedLaunchArgs = resolveOmpLaunchArgs(options.settings.launchArgs);
      if (!resolvedLaunchArgs.ok) {
        return yield* protocolError(resolvedLaunchArgs.message);
      }

      const mcpSession = yield* mcpSessions.read(input.threadId);
      const mcpPluginDir =
        mcpSession === undefined
          ? undefined
          : yield* materializeOmpMcpPluginDir(host.paths.providerStatusCacheDir, mcpSession).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.catch((cause) =>
                Effect.logWarning("Failed to stage OMP T3 MCP plugin directory.", {
                  providerSessionId: input.providerSessionId,
                  cause,
                }).pipe(Effect.as(undefined)),
              ),
            );

      const launch = buildOmpRpcLaunch({
        settings: options.settings,
        launchArgs: resolvedLaunchArgs.args,
        environment: {
          ...options.environment,
          ...ProviderAdapter.runtimePolicyEnvironment(input.runtimePolicy),
          T3CODE_THREAD_ID: input.threadId,
        },
        mcpPluginDir,
        sessionPath: input.initialNativeThreadId,
        extraRoots: input.runtimePolicy.workspace?.extraRoots,
        runtimeMode: input.runtimePolicy.runtimeMode,
      });

      const scopedLaunch = yield* agentScope.wrap({
        command: options.settings.binaryPath || "omp",
        args: launch.args,
        name: "omp",
        threadId: input.threadId,
        env: launch.env,
      });
      const scopeUnit = scopedLaunch.unit;
      const stopper = createScopeStopper(agentScope, scopeUnit);
      yield* Effect.addFinalizer(() => stopper.stop());

      const rawConnection = yield* makeOmpRpcConnection({
        command: scopedLaunch.command,
        args: scopedLaunch.args,
        cwd,
        env: launch.env,
        hold: (pid) =>
          scopeUnit === undefined
            ? trackAgentProcess(agentScope, scope, pid, "omp", input.threadId)
            : agentScope.hold(scopeUnit, pid),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: OMP_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );

      yield* Effect.addFinalizer(() => Effect.sync(stopper.beginTeardown));
      if (host.trackAgent !== undefined) {
        yield* Effect.acquireRelease(Effect.sync(host.trackAgent), (release) =>
          Effect.sync(release),
        );
      }
      if (scopeUnit !== undefined) {
        yield* rawConnection.exited.pipe(
          Effect.matchEffect({
            onFailure: (error) => stopper.stop(exitSignalFromCause(error.cause) === "SIGKILL"),
            onSuccess: () => stopper.stop(false),
          }),
          Effect.forkIn(scope),
        );
      }

      const connection: OmpRpcConnection = {
        ...rawConnection,
        terminate: Effect.sync(stopper.beginTeardown).pipe(Effect.andThen(rawConnection.terminate)),
      };

      // Negotiate v2 framing and opt into subagent progress + structured ask dialogs once ready arrives.
      yield* connection.awaitReady(5_000).pipe(
        Effect.flatMap((ready) => {
          if (ready === undefined) return Effect.void;
          return Effect.gen(function* () {
            if (ready.supportedProtocolVersions.includes(2)) {
              yield* connection
                .request({ type: "negotiate_protocol", protocolVersion: 2 }, 5_000)
                .pipe(Effect.ignore);
            }
            yield* connection
              .request({ type: "set_subagent_subscription", level: "progress" }, 5_000)
              .pipe(Effect.ignore);
            yield* connection
              .request({ type: "set_ask_dialog", enabled: true }, 5_000)
              .pipe(Effect.ignore);
          });
        }),
        Effect.ignore,
        Effect.forkIn(scope),
      );

      const now = yield* DateTime.now;
      let sessionEntity: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: OMP_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities: OmpProviderCapabilities,
        extensionStatuses: [],
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };

      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterEvent,
        ProviderAdapter.ProviderAdapterError | Cause.Done
      >();
      const pendingPrompts = new Map<string, PendingOmpPrompt>();
      const sessionApprovals = new Set<string>();
      const sessionEventPermit = yield* Semaphore.make(1);
      let threadState: OmpThreadState | null = null;
      let closed = false;
      let stopRequested = false;
      let appliedModel: string | null = null;
      let appliedThinking: string | null = null;
      let baselineModel: { readonly provider: string; readonly modelId: string } | null = null;
      let baselineThinking: string | null = null;
      let contextWindow: number | null = null;
      let discoveredModels: ReadonlyArray<unknown> | null = null;
      const modelContextWindows = new Map<string, number>();
      let nextPromptId = 0;

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          closed = true;
        }),
      );

      const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
        Queue.offer(events, event).pipe(Effect.asVoid);

      const emitSteerStatus = (
        turn: ActiveOmpTurn,
        messageId: MessageId,
        status: "pending" | "completed" | "cancelled",
      ) =>
        emit({
          type: "steer.updated",
          driver: OMP_PROVIDER,
          threadId: turn.turnInput.threadId,
          runId: turn.turnInput.runId,
          messageId,
          status,
        });

      const updateProviderSession = Effect.fnUntraced(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null = sessionEntity.lastError,
      ) {
        const updatedAt = yield* DateTime.now;
        sessionEntity = {
          ...sessionEntity,
          status,
          lastError,
          updatedAt,
          ...(status === "stopped" ? { extensionStatuses: [] } : {}),
        };
        yield* emit({
          type: "provider_session.updated",
          driver: OMP_PROVIDER,
          providerSession: sessionEntity,
        });
      });

      const updateProviderThread = Effect.fnUntraced(function* (
        state: OmpThreadState,
        patch: Partial<OrchestrationV2ProviderThread>,
      ) {
        const updatedAt = yield* DateTime.now;
        state.providerThread = { ...state.providerThread, ...patch, updatedAt };
        yield* emit({
          type: "provider_thread.updated",
          driver: OMP_PROVIDER,
          providerThread: state.providerThread,
        });
      });

      const itemOrdinal = (turn: ActiveOmpTurn, nativeItemId: string): number => {
        const existing = turn.itemOrdinals.get(nativeItemId);
        if (existing !== undefined) return existing;
        const ordinal = turn.nextItemOrdinal++;
        turn.itemOrdinals.set(nativeItemId, ordinal);
        return ordinal;
      };

      const baseItemFields = (
        turn: ActiveOmpTurn,
        nativeItemId: string,
        startedAt: DateTime.Utc,
        updatedAt: DateTime.Utc,
        parentNativeItemId?: string,
      ) => ({
        id: idAllocator.derive.turnItemFromProviderItem({
          driver: OMP_PROVIDER,
          nativeItemId,
        }),
        threadId: turn.turnInput.threadId,
        runId: turn.turnInput.runId,
        nodeId: idAllocator.derive.nodeFromProviderItem({
          driver: OMP_PROVIDER,
          nativeItemId,
        }),
        providerThreadId: turn.turnInput.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        nativeItemRef: providerRef(nativeItemId),
        parentItemId:
          parentNativeItemId === undefined
            ? null
            : idAllocator.derive.turnItemFromProviderItem({
                driver: OMP_PROVIDER,
                nativeItemId: parentNativeItemId,
              }),
        ordinal: itemOrdinal(turn, nativeItemId),
        startedAt,
        updatedAt,
      });

      const emitItemNode = (
        turn: ActiveOmpTurn,
        nativeItemId: string,
        kind: OrchestrationV2ExecutionNode["kind"],
        status: OrchestrationV2ExecutionNode["status"],
        startedAt: DateTime.Utc,
        completedAt: DateTime.Utc | null,
        parentNativeItemId?: string,
      ) =>
        emit({
          type: "node.updated",
          driver: OMP_PROVIDER,
          node: {
            id: idAllocator.derive.nodeFromProviderItem({
              driver: OMP_PROVIDER,
              nativeItemId,
            }),
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            parentNodeId:
              parentNativeItemId === undefined
                ? turn.turnInput.rootNodeId
                : idAllocator.derive.nodeFromProviderItem({
                    driver: OMP_PROVIDER,
                    nativeItemId: parentNativeItemId,
                  }),
            rootNodeId: turn.turnInput.rootNodeId,
            kind,
            status,
            countsForRun: false,
            providerThreadId: turn.turnInput.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: providerRef(nativeItemId),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt,
          },
        });

      const emitStreamItem = Effect.fnUntraced(function* (
        turn: ActiveOmpTurn,
        item: OmpStreamItemState,
        streaming: boolean,
      ) {
        const firstPublication = !item.published;
        item.published = true;
        const emittedAt = yield* DateTime.now;
        const base = baseItemFields(turn, item.nativeItemId, item.startedAt, emittedAt);
        if (firstPublication || !streaming) {
          yield* emitItemNode(
            turn,
            item.nativeItemId,
            item.kind,
            streaming ? "running" : "completed",
            item.startedAt,
            streaming ? null : emittedAt,
          );
        }
        if (item.kind === "assistant_message") {
          const messageId = idAllocator.derive.messageFromProviderItem({
            driver: OMP_PROVIDER,
            nativeItemId: item.nativeItemId,
          });
          yield* emit({
            type: "message.updated",
            driver: OMP_PROVIDER,
            message: {
              id: messageId,
              threadId: turn.turnInput.threadId,
              runId: turn.turnInput.runId,
              nodeId: base.nodeId,
              role: "assistant",
              text: item.text,
              attachments: [],
              streaming,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: item.startedAt,
              updatedAt: emittedAt,
            },
          });
          yield* emit({
            type: "turn_item.updated",
            driver: OMP_PROVIDER,
            turnItem: {
              ...base,
              status: streaming ? "running" : "completed",
              title: null,
              completedAt: streaming ? null : emittedAt,
              type: "assistant_message",
              messageId,
              text: item.text,
              streaming,
            },
          });
          return;
        }
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: {
            ...base,
            status: streaming ? "running" : "completed",
            title: null,
            completedAt: streaming ? null : emittedAt,
            type: "reasoning",
            text: item.text,
            streaming,
          },
        });
      });

      const scheduleStreamFlush = Effect.fnUntraced(function* (
        turn: ActiveOmpTurn,
        item: OmpStreamItemState,
      ) {
        if (item.flushScheduled || item.completed) return;
        item.flushScheduled = true;
        yield* Effect.sleep(Duration.millis(STREAM_FLUSH_MS)).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              item.flushScheduled = false;
              return item.completed || item.text.trim().length === 0
                ? Effect.void
                : emitStreamItem(turn, item, true);
            }),
          ),
          Effect.forkIn(scope),
        );
      });

      const streamItemFor = Effect.fnUntraced(function* (
        turn: ActiveOmpTurn,
        kind: OmpStreamItemState["kind"],
        contentIndex: number,
      ) {
        const nativeItemId = `${turn.providerTurn.id}:m${turn.messageOrdinal}:c${contentIndex}`;
        const existing = turn.streamItems.get(nativeItemId);
        if (existing !== undefined) return existing;
        const startedAt = yield* DateTime.now;
        const item: OmpStreamItemState = {
          nativeItemId,
          kind,
          text: "",
          completed: false,
          flushScheduled: false,
          published: false,
          startedAt,
        };
        turn.streamItems.set(nativeItemId, item);
        itemOrdinal(turn, nativeItemId);
        return item;
      });

      const completeStreamItem = (turn: ActiveOmpTurn, item: OmpStreamItemState, text?: string) =>
        Effect.suspend(() => {
          if (item.completed) return Effect.void;
          item.completed = true;
          if (text !== undefined && text.length > 0) item.text = text;
          return item.text.trim().length === 0 && !item.published
            ? Effect.void
            : emitStreamItem(turn, item, false);
        });

      const completeOpenStreamItems = (turn: ActiveOmpTurn) =>
        Effect.forEach(
          Array.from(turn.streamItems.values()).filter((item) => !item.completed),
          (item) => completeStreamItem(turn, item),
          { discard: true },
        );

      const emitSubagent = Effect.fnUntraced(function* (
        turn: ActiveOmpTurn,
        subagentKey: string,
        data: {
          readonly parentToolCallId?: string | undefined;
          readonly title: string;
          readonly prompt: string;
          readonly model: string | null;
          readonly status: OrchestrationV2Subagent["status"];
          readonly progress?: string | undefined;
          readonly result: string | null;
        },
      ) {
        turn.usedSubagents = true;
        const emittedAt = yield* DateTime.now;
        const nativeTaskId = `subagent:${subagentKey}`;
        const existing = turn.openSubagents.get(subagentKey);
        const startedAt = existing?.startedAt ?? emittedAt;
        const parentNodeId =
          data.parentToolCallId === undefined
            ? turn.turnInput.rootNodeId
            : idAllocator.derive.nodeFromProviderItem({
                driver: OMP_PROVIDER,
                nativeItemId: data.parentToolCallId,
              });
        const subagentId = idAllocator.derive.nodeFromProviderItem({
          driver: OMP_PROVIDER,
          nativeItemId: nativeTaskId,
        });
        const finished =
          data.status !== "running" && data.status !== "pending" && data.status !== "waiting";
        if (finished) {
          turn.openSubagents.delete(subagentKey);
        } else {
          turn.openSubagents.set(subagentKey, {
            subagentId: subagentKey,
            parentToolCallId: data.parentToolCallId,
            title: data.title,
            prompt: data.prompt,
            model: data.model,
            startedAt,
            status: data.status,
          });
        }
        const progress = data.progress === undefined ? {} : { progress: data.progress };
        yield* emit({
          type: "subagent.updated",
          driver: OMP_PROVIDER,
          subagent: {
            id: subagentId,
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            parentNodeId,
            origin: "provider_native",
            createdBy: "agent",
            driver: OMP_PROVIDER,
            providerInstanceId: options.instanceId,
            providerThreadId: turn.turnInput.providerThread.id,
            childThreadId: null,
            nativeTaskRef: providerRef(subagentKey),
            prompt: data.prompt,
            title: data.title,
            model: data.model,
            status: data.status,
            ...progress,
            result: data.result,
            startedAt,
            completedAt: finished ? emittedAt : null,
            updatedAt: emittedAt,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: {
            ...baseItemFields(turn, nativeTaskId, startedAt, emittedAt, data.parentToolCallId),
            status: data.status,
            title: data.title,
            completedAt: finished ? emittedAt : null,
            type: "subagent",
            subagentId,
            origin: "provider_native",
            driver: OMP_PROVIDER,
            providerInstanceId: options.instanceId,
            childThreadId: null,
            prompt: data.prompt,
            ...progress,
            result: data.result,
          },
        });
      });

      const emitCommandOutputDelta = (turn: ActiveOmpTurn, toolCallId: string, result: unknown) =>
        Effect.suspend(() => {
          const text = contentText(recordField(result, "content"));
          const tail = Buffer.from(text, "utf8");
          const totalBytes =
            recordNumber(recordField(recordField(result, "details"), "truncation"), "totalBytes") ??
            tail.length;
          const previousBytes = turn.commandOutputBytes.get(toolCallId) ?? 0;
          turn.commandOutputBytes.set(toolCallId, totalBytes);
          if (totalBytes <= previousBytes) return Effect.void;
          let start = Math.max(0, tail.length - (totalBytes - previousBytes));
          while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start++;
          const chunk = tail.subarray(start).toString("utf8");
          if (chunk.length === 0) return Effect.void;
          return emit({
            type: "command_output.delta",
            driver: OMP_PROVIDER,
            threadId: turn.turnInput.threadId,
            itemId: idAllocator.derive.turnItemFromProviderItem({
              driver: OMP_PROVIDER,
              nativeItemId: toolCallId,
            }),
            chunk,
          });
        });

      const emitToolItem = Effect.fnUntraced(function* (
        turn: ActiveOmpTurn,
        event: OmpRpcRecord,
        phase: "start" | "update" | "end",
      ) {
        const toolCallId = recordString(event, "toolCallId");
        const toolName =
          recordString(event, "toolName") ?? turn.openTools.get(toolCallId ?? "") ?? "tool";
        const parentToolCallId = recordString(event, "parentToolCallId");
        if (toolCallId === undefined) return;
        if (phase === "end") {
          turn.openTools.delete(toolCallId);
        } else {
          turn.openTools.set(toolCallId, toolName);
        }
        if (phase === "update" && (toolName === "bash" || toolName === "powershell")) {
          yield* emitCommandOutputDelta(turn, toolCallId, event["partialResult"]);
          return;
        }
        if (phase === "start") {
          turn.toolArgs.set(toolCallId, event["args"]);
        }
        const args = event["args"] ?? turn.toolArgs.get(toolCallId);
        const emittedAt = yield* DateTime.now;
        const startedAt = turn.toolStartedAt.get(toolCallId) ?? emittedAt;
        turn.toolStartedAt.set(toolCallId, startedAt);
        const completed = phase === "end";
        const isError = event["isError"] === true;
        const resultRecord = completed ? event["result"] : event["partialResult"];
        const outputText = contentText(recordField(resultRecord, "content"));
        const status: OrchestrationV2ExecutionNode["status"] = completed
          ? isError
            ? turn.interrupted || turn.nativeAborted || event["aborted"] === true
              ? "interrupted"
              : "failed"
            : "completed"
          : "running";
        const base = baseItemFields(turn, toolCallId, startedAt, emittedAt, parentToolCallId);
        yield* emitItemNode(
          turn,
          toolCallId,
          "tool_call",
          status,
          startedAt,
          completed ? emittedAt : null,
          parentToolCallId,
        );
        const shared = {
          ...base,
          status,
          completedAt: completed ? emittedAt : null,
        } as const;

        if (toolName === "bash" || toolName === "powershell") {
          const exitCode =
            recordNumber(recordField(resultRecord, "structuredContent"), "exit_code") ??
            recordNumber(recordField(resultRecord, "details"), "exitCode");
          yield* emit({
            type: "turn_item.updated",
            driver: OMP_PROVIDER,
            turnItem: {
              ...shared,
              title: toolName,
              type: "command_execution",
              input: recordString(args, "command") ?? "",
              ...commandDescription(args),
              ...(outputText.length > 0 ? { output: outputText } : {}),
              ...(exitCode === undefined ? {} : { exitCode }),
            },
          });
          return;
        }

        if (OMP_FILE_CHANGE_TOOLS.has(toolName)) {
          const rawPath = recordString(args, "path") ?? recordString(args, "file_path");
          const fileName = rawPath?.replace(/^@/, "").trim();
          if (fileName) {
            const patch = recordString(recordField(resultRecord, "details"), "patch");
            const diffStr =
              patch ?? (isError && outputText.trim().length > 0 ? outputText : undefined);
            const newStr = toolName === "write" ? recordString(args, "content") : undefined;
            yield* emit({
              type: "turn_item.updated",
              driver: OMP_PROVIDER,
              turnItem: {
                ...shared,
                title: toolName,
                type: "file_change",
                ...(toolName === "edit" || toolName === "ast_edit" ? { operation: "edit" } : {}),
                fileName,
                ...(diffStr === undefined ? {} : { diffStr }),
                ...(newStr === undefined ? {} : { newStr }),
              },
            });
            return;
          }
        }

        const output = ompToolOutput(resultRecord, toolName);
        const readPath =
          toolName === "read"
            ? (recordString(args, "path") ?? recordString(args, "file_path"))
                ?.replace(/^@/, "")
                .trim()
            : undefined;
        const viewedImagePath = viewedImagePreviewPath(readPath);
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: {
            ...shared,
            title: toolName,
            type: "dynamic_tool",
            ...mcpToolPresentation({ toolName }),
            toolName,
            input: args ?? {},
            ...(output === undefined ? {} : { output }),
            ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
          },
        });

        // Project OMP `task` tool calls (including agent:// subagent handles) into subagent cards.
        if (toolName === "task") {
          const details = recordField(resultRecord, "details");
          const tasks = recordField(args, "tasks");
          const results = recordField(details, "results");
          if (Array.isArray(results) && results.length > 0) {
            for (const [index, entry] of results.entries()) {
              const id =
                recordString(entry, "id") ??
                recordString(entry, "subagentId") ??
                extractAgentUri(recordString(entry, "output")) ??
                `${toolCallId}:${index}`;
              const agent = recordString(entry, "agent") ?? recordString(args, "agent") ?? "task";
              const taskPrompt =
                recordString(entry, "task") ?? recordString(entry, "description") ?? "";
              const model = recordString(entry, "model") ?? null;
              const entryStatus = completed
                ? recordBoolean(entry, "aborted") === true
                  ? "interrupted"
                  : recordBoolean(entry, "isError") === true ||
                      (recordNumber(entry, "exitCode") ?? 0) !== 0
                    ? "failed"
                    : "completed"
                : mapOmpSubagentStatus(recordString(entry, "status"));
              const entryOutput =
                recordString(entry, "output") ??
                recordString(entry, "error") ??
                contentText(recordField(entry, "content"));
              yield* emitSubagent(turn, id, {
                parentToolCallId: toolCallId,
                title: agent,
                prompt: taskPrompt,
                model,
                status: entryStatus,
                result: completed && entryOutput.length > 0 ? entryOutput.slice(0, 10_000) : null,
              });
            }
          } else if (Array.isArray(tasks) && tasks.length > 0) {
            const agent = recordString(args, "agent") ?? "task";
            for (const [index, entry] of tasks.entries()) {
              const id = recordString(entry, "id") ?? `${toolCallId}:${index}`;
              const prompt =
                recordString(entry, "assignment") ??
                recordString(entry, "description") ??
                recordString(args, "context") ??
                "";
              yield* emitSubagent(turn, id, {
                parentToolCallId: toolCallId,
                title: recordString(entry, "description") ?? agent,
                prompt,
                model: null,
                status: completed ? status : "running",
                result: completed && outputText.length > 0 ? outputText.slice(0, 10_000) : null,
              });
            }
          } else {
            const agentId =
              recordString(details, "subagentId") ?? extractAgentUri(outputText) ?? toolCallId;
            yield* emitSubagent(turn, agentId, {
              parentToolCallId: toolCallId,
              title: recordString(args, "agent") ?? "task",
              prompt:
                recordString(args, "description") ??
                recordString(args, "context") ??
                recordString(args, "prompt") ??
                "",
              model: recordString(args, "model") ?? null,
              status: completed ? status : "running",
              result: completed && outputText.length > 0 ? outputText.slice(0, 10_000) : null,
            });
          }
        }
      });

      const emitSystemNotice = Effect.fnUntraced(function* (
        turn: ActiveOmpTurn,
        nativeItemId: string,
        message: string,
        level?: "info" | "warning" | "error",
      ) {
        const emittedAt = yield* DateTime.now;
        yield* emitItemNode(turn, nativeItemId, "system", "completed", emittedAt, emittedAt);
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: {
            ...baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
            status: "completed",
            completedAt: emittedAt,
            title: message,
            type: "system_notice",
            message,
            ...(level === undefined ? {} : { level }),
          },
        });
      });

      const emitCompaction = Effect.fnUntraced(function* (
        turn: ActiveOmpTurn,
        compaction: OmpCompactionState,
        status: "running" | "completed" | "failed" | "cancelled",
        details: {
          readonly summary?: string;
          readonly beforeTokenCount?: number;
          readonly afterTokenCount?: number;
        } = {},
      ) {
        const emittedAt = yield* DateTime.now;
        const completedAt = status === "running" ? null : emittedAt;
        const title =
          status === "running"
            ? "Compacting context..."
            : status === "completed"
              ? "Context compacted"
              : status === "cancelled"
                ? "Context compaction stopped"
                : "Context compaction failed";
        yield* emitItemNode(
          turn,
          compaction.nativeItemId,
          "system",
          status,
          compaction.startedAt,
          completedAt,
        );
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: {
            ...baseItemFields(turn, compaction.nativeItemId, compaction.startedAt, emittedAt),
            status,
            title,
            completedAt,
            type: "compaction",
            driver: OMP_PROVIDER,
            ...details,
          },
        });
      });

      const emitProviderRetry = Effect.fnUntraced(function* (
        turn: ActiveOmpTurn,
        providerRetry: OmpProviderRetryState,
        status: "running" | "completed" | "failed" | "interrupted" | "cancelled",
        updatedAt: DateTime.Utc,
      ) {
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: makeProviderRetryTurnItem({
            driver: OMP_PROVIDER,
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            nodeId: turn.turnInput.rootNodeId,
            providerThreadId: turn.turnInput.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            itemOrdinal: providerRetry.itemOrdinal,
            failure: providerRetry.failure,
            retry: providerRetry.retry,
            status,
            startedAt: providerRetry.startedAt,
            updatedAt,
          }),
        });
      });

      const cancelPrompt = Effect.fnUntraced(function* (
        pending: PendingOmpPrompt,
        resolvedAt: DateTime.Utc,
        sendWireCancel = true,
      ) {
        if (sendWireCancel) {
          yield* connection
            .send({
              type: "extension_ui_response",
              id: pending.nativeRequestId,
              cancelled: true,
            })
            .pipe(Effect.ignore);
        }
        pending.runtimeRequest = {
          ...pending.runtimeRequest,
          status: "cancelled",
          resolvedAt,
        };
        yield* emit({
          type: "runtime_request.updated",
          driver: OMP_PROVIDER,
          threadId: pending.node.threadId,
          runtimeRequest: pending.runtimeRequest,
        });
        yield* emit({
          type: "node.updated",
          driver: OMP_PROVIDER,
          node: { ...pending.node, status: "cancelled", completedAt: resolvedAt },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: {
            ...pending.turnItem,
            status: "cancelled",
            completedAt: resolvedAt,
            updatedAt: resolvedAt,
          },
        });
      });

      const cancelPendingPrompts = Effect.fnUntraced(function* (
        resolvedAt: DateTime.Utc,
        sendWireCancel = true,
      ) {
        const pending = Array.from(pendingPrompts.values());
        pendingPrompts.clear();
        yield* Effect.forEach(
          pending,
          (prompt) => cancelPrompt(prompt, resolvedAt, sendWireCancel),
          { discard: true },
        );
      });

      const updateExtensionStatus = Effect.fnUntraced(function* (event: OmpRpcRecord) {
        if (closed || stopRequested || sessionEntity.status === "stopped") return;
        const key = recordString(event, "statusKey");
        const rawText = recordField(event, "statusText");
        if (
          key === undefined ||
          key.trim().length === 0 ||
          key.length > MAX_EXTENSION_STATUS_KEY_LENGTH ||
          (rawText !== undefined && typeof rawText !== "string")
        ) {
          return;
        }
        const text =
          typeof rawText === "string"
            ? NodeUtil.stripVTControlCharacters(
                rawText.slice(0, MAX_EXTENSION_STATUS_TEXT_LENGTH * 4),
              )
                .replaceAll(/\p{Cc}/gu, " ")
                .trim()
                .slice(0, MAX_EXTENSION_STATUS_TEXT_LENGTH)
            : "";
        const statuses = sessionEntity.extensionStatuses ?? [];
        const index = statuses.findIndex((status) => status.key === key);
        if (
          index < 0
            ? text.length === 0 || statuses.length >= MAX_EXTENSION_STATUSES
            : statuses[index]?.text === text
        ) {
          return;
        }
        sessionEntity = {
          ...sessionEntity,
          extensionStatuses:
            text.length === 0
              ? statuses.filter((status) => status.key !== key)
              : index < 0
                ? [...statuses, { key, text }]
                : statuses.map((status) => (status.key === key ? { key, text } : status)),
        };
        yield* updateProviderSession(sessionEntity.status);
      });

      const handleExtensionUiRequest = Effect.fnUntraced(function* (event: OmpRpcRecord) {
        const method = recordString(event, "method");
        const nativeRequestId = recordString(event, "id");
        if (method === undefined) return;

        if (method === "setStatus") {
          yield* updateExtensionStatus(event);
          return;
        }

        if (method === "notify") {
          const turn = threadState?.activeTurn ?? null;
          const message = recordString(event, "message") ?? "";
          if (turn === null || message.length === 0) return;
          const notifyType = recordString(event, "notifyType");
          yield* emitSystemNotice(
            turn,
            `notify:${turn.providerTurn.id}:${turn.nextItemOrdinal}`,
            message,
            notifyType === "warning" || notifyType === "error" ? notifyType : "info",
          );
          return;
        }

        if (method === "cancel") {
          const targetId = recordString(event, "targetId");
          if (targetId === undefined) return;
          for (const [key, pending] of pendingPrompts) {
            if (pending.nativeRequestId === targetId) {
              pendingPrompts.delete(key);
              yield* cancelPrompt(pending, yield* DateTime.now, false);
            }
          }
          return;
        }

        if (method === "form") {
          // OMP spec requires hosts without an HTML form renderer to reply cancelled so ask does not hang.
          if (nativeRequestId !== undefined) {
            yield* connection
              .send({ type: "extension_ui_response", id: nativeRequestId, cancelled: true })
              .pipe(Effect.ignore);
          }
          return;
        }

        if (
          method !== "select" &&
          method !== "confirm" &&
          method !== "input" &&
          method !== "editor" &&
          method !== "ask"
        ) {
          return;
        }
        if (nativeRequestId === undefined) return;

        const title = recordString(event, "title") ?? method;
        const message = recordString(event, "message") ?? title;
        const isApprovalSelect = method === "select" && recordBoolean(event, "approval") === true;
        const isApproval = method === "confirm" || isApprovalSelect;
        const approvalKey = `${title.length}:${title}${message}`;
        const rawOptions = Array.isArray(event["options"])
          ? event["options"].filter((option): option is string => typeof option === "string")
          : [];

        if (isApproval && sessionApprovals.has(approvalKey)) {
          const response =
            method === "confirm"
              ? { confirmed: true }
              : pickApprovalSelectOption(rawOptions, "acceptForSession");
          yield* connection
            .send({ type: "extension_ui_response", id: nativeRequestId, ...response })
            .pipe(Effect.ignore);
          return;
        }

        const state = threadState;
        const turn = state?.activeTurn ?? null;
        const createdAt = yield* DateTime.now;
        const requestId = yield* idAllocator.allocate.runtimeRequest({
          driver: OMP_PROVIDER,
          ...(turn === null ? {} : { providerTurnId: turn.providerTurn.id }),
          nativeRequestId,
        });
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const threadId =
          turn?.turnInput.threadId ?? state?.providerThread.appThreadId ?? input.threadId;
        const providerThreadId = state?.providerThread.id ?? null;
        const providerTurnId = turn?.providerTurn.id ?? null;

        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId,
          nativeRequestRef: providerRef(nativeRequestId),
          kind: isApproval ? ompApprovalRequestKind(title) : "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: input.providerSessionId },
          createdAt,
          resolvedAt: null,
        };
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId,
          runId: turn?.turnInput.runId ?? null,
          parentNodeId: turn?.turnInput.rootNodeId ?? null,
          rootNodeId: turn?.turnInput.rootNodeId ?? nodeId,
          kind: isApproval ? "approval_request" : "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId,
          providerTurnId,
          nativeItemRef: providerRef(nativeRequestId),
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: createdAt,
          completedAt: null,
        };
        const itemBase = {
          id: idAllocator.derive.approvalTurnItem({ requestId }),
          threadId,
          runId: turn?.turnInput.runId ?? null,
          nodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: providerRef(nativeRequestId),
          parentItemId: null,
          ordinal: turn === null ? 0 : itemOrdinal(turn, nativeRequestId),
          status: "waiting" as const,
          title,
          startedAt: createdAt,
          completedAt: null,
          updatedAt: createdAt,
        };

        const askParsed = method === "ask" ? parseOmpAskQuestions(event) : undefined;
        const turnItem: OrchestrationV2TurnItem = isApproval
          ? {
              ...itemBase,
              type: "approval_request",
              requestId,
              requestKind: ompApprovalRequestKind(title),
              prompt: message,
            }
          : {
              ...itemBase,
              type: "user_input_request",
              requestId,
              questions:
                askParsed !== undefined && askParsed.questions.length > 0
                  ? askParsed.questions
                  : [
                      ompQuestion(
                        nativeRequestId,
                        method === "ask" ? "input" : method,
                        title,
                        event,
                      ),
                    ],
            };

        const pending: PendingOmpPrompt = {
          nativeRequestId,
          method,
          isApprovalSelect,
          options: rawOptions,
          askQuestions: askParsed?.meta ?? [],
          questionId: nativeRequestId,
          approvalKey,
          runtimeRequest,
          node,
          turnItem,
        };
        pendingPrompts.set(String(requestId), pending);
        yield* emit({
          type: "runtime_request.updated",
          driver: OMP_PROVIDER,
          threadId,
          runtimeRequest,
        });
        yield* emit({ type: "node.updated", driver: OMP_PROVIDER, node });
        yield* emit({ type: "turn_item.updated", driver: OMP_PROVIDER, turnItem });
      });

      const readTokenUsage = (turn: ActiveOmpTurn, updatedAt: DateTime.Utc) =>
        connection.request({ type: "get_session_stats" }, 2_000).pipe(
          Effect.map((stats): OrchestrationV2ProviderTurnTokenUsage | undefined => {
            const contextUsage = recordField(stats, "contextUsage");
            const maxTokens =
              nonNegativeInteger(contextUsage, "contextWindow") ?? contextWindow ?? undefined;
            const usedTokens = nonNegativeInteger(contextUsage, "tokens");
            if (usedTokens === undefined || maxTokens === undefined || maxTokens === 0) {
              return undefined;
            }
            return {
              usedTokens,
              maxTokens,
              ...turn.lastMessageUsage,
              updatedAt: DateTime.formatIso(updatedAt),
            };
          }),
          Effect.orElseSucceed(() => undefined),
        );

      const addMessageUsage = (turn: ActiveOmpTurn, usage: unknown) => {
        const inputTokens = nonNegativeInteger(usage, "input");
        const outputTokens = nonNegativeInteger(usage, "output");
        turn.usage.messages += 1;
        if (inputTokens === undefined || outputTokens === undefined) return;
        turn.usage.counted += 1;
        turn.usage.input += inputTokens;
        turn.usage.cacheRead += nonNegativeInteger(usage, "cacheRead") ?? 0;
        turn.usage.cacheWrite += nonNegativeInteger(usage, "cacheWrite") ?? 0;
        turn.usage.output += outputTokens;
      };

      const turnTokenUsage = (
        turn: ActiveOmpTurn,
        status: OrchestrationV2ProviderTurn["status"],
      ): TurnTokenUsage => {
        if (turn.usage.counted === 0) {
          return {
            usageScope: "main_agent",
            usageStatus: "unavailable",
            hasSubagents: turn.usedSubagents,
          };
        }
        return {
          usageScope: "main_agent",
          usageStatus:
            status === "completed" && turn.usage.counted === turn.usage.messages
              ? "complete"
              : "partial",
          inputTokens: turn.usage.input + turn.usage.cacheRead + turn.usage.cacheWrite,
          cachedInputTokens: turn.usage.cacheRead,
          cacheCreationTokens: turn.usage.cacheWrite,
          outputTokens: turn.usage.output,
          hasSubagents: turn.usedSubagents,
        };
      };

      const reportLiveUsage = Effect.fnUntraced(function* (turn: ActiveOmpTurn, usage: unknown) {
        const usedTokens = nonNegativeInteger(usage, "totalTokens");
        if (usedTokens !== undefined && usedTokens > 0) {
          turn.lastMessageUsage = ompMessageTokenUsage(usage);
        }
        if (
          usedTokens === undefined ||
          usedTokens === 0 ||
          usedTokens === turn.lastLiveUsedTokens ||
          contextWindow === null ||
          contextWindow === 0
        ) {
          return;
        }
        turn.lastLiveUsedTokens = usedTokens;
        const updatedAt = yield* DateTime.now;
        yield* emit({
          type: "provider_turn.updated",
          driver: OMP_PROVIDER,
          threadId: turn.turnInput.threadId,
          providerTurn: {
            ...turn.providerTurn,
            tokenUsage: {
              usedTokens,
              maxTokens: contextWindow,
              ...turn.lastMessageUsage,
              updatedAt: DateTime.formatIso(updatedAt),
            },
          },
        });
      });

      const finalizeTurn = Effect.fnUntraced(function* (
        state: OmpThreadState,
        finalizeOptions?: {
          readonly readStats?: boolean;
          readonly threadDisposition?: "reusable" | "broken";
          readonly sendWireCancel?: boolean;
        },
      ) {
        const turn = state.activeTurn;
        if (turn === null) return;
        state.activeTurn = null;
        yield* Deferred.succeed(turn.turnStartedDeferred, undefined);
        const interrupted = turn.interrupted || turn.nativeAborted;
        const completedAt = yield* DateTime.now;
        const disposition = finalizeOptions?.threadDisposition ?? "reusable";
        const sendWireCancel = finalizeOptions?.sendWireCancel ?? true;

        yield* completeOpenStreamItems(turn);
        for (const [toolCallId, toolName] of Array.from(turn.openTools.entries())) {
          yield* emitToolItem(
            turn,
            {
              toolCallId,
              toolName,
              isError: true,
              aborted: interrupted,
            },
            "end",
          );
        }
        for (const [subagentKey, subagent] of Array.from(turn.openSubagents.entries())) {
          yield* emitSubagent(turn, subagentKey, {
            parentToolCallId: subagent.parentToolCallId,
            title: subagent.title,
            prompt: subagent.prompt,
            model: subagent.model,
            status: interrupted ? "interrupted" : turn.failure !== null ? "failed" : "completed",
            result: null,
          });
        }
        if (turn.activeCompaction !== null) {
          const compactionStatus = interrupted
            ? "cancelled"
            : turn.failure === null
              ? "completed"
              : "failed";
          yield* emitCompaction(turn, turn.activeCompaction, compactionStatus);
          turn.activeCompaction = null;
        }
        if (turn.activeProviderRetry !== null) {
          const retryStatus = interrupted
            ? "interrupted"
            : turn.failure === null
              ? "completed"
              : "failed";
          yield* emitProviderRetry(turn, turn.activeProviderRetry, retryStatus, completedAt);
          turn.activeProviderRetry = null;
        }
        yield* cancelPendingPrompts(completedAt, sendWireCancel);

        for (const messageId of turn.unreadSteers.splice(0)) {
          yield* emitSteerStatus(
            turn,
            messageId,
            interrupted || disposition === "broken" ? "cancelled" : "completed",
          );
        }

        const failure = interrupted ? null : turn.failure;
        const status: OrchestrationV2ProviderTurn["status"] = interrupted
          ? "interrupted"
          : failure !== null
            ? "failed"
            : "completed";
        const tokenUsage =
          finalizeOptions?.readStats !== false && disposition === "reusable"
            ? yield* readTokenUsage(turn, completedAt)
            : undefined;

        yield* emit({
          type: "provider_turn.updated",
          driver: OMP_PROVIDER,
          threadId: turn.turnInput.threadId,
          providerTurn: {
            ...turn.providerTurn,
            ...(state.providerThread.nativeThreadRef === null
              ? {}
              : { nativeThreadRef: state.providerThread.nativeThreadRef }),
            status,
            completedAt,
            ...(tokenUsage === undefined ? {} : { tokenUsage }),
            turnTokenUsage: turnTokenUsage(turn, status),
            ...(turn.reportedModel === undefined ? {} : { model: turn.reportedModel }),
          },
        });
        yield* updateProviderThread(state, { status: "idle" });
        yield* updateProviderSession(
          failure !== null ? "error" : "ready",
          failure?.message ?? null,
        );

        if (failure !== null) {
          const failureItemId = `terminal-failure:${turn.providerTurn.id}`;
          const failureOrdinal = itemOrdinal(turn, failureItemId);
          yield* emit({
            type: "turn_item.updated",
            driver: OMP_PROVIDER,
            turnItem: {
              ...baseItemFields(turn, failureItemId, completedAt, completedAt),
              status: "failed",
              title: failure.class === "usage_limit" ? "Usage limit reached" : "Provider error",
              completedAt,
              type: "error",
              failure,
            },
          });
          yield* emit({
            type: "turn.terminal",
            driver: OMP_PROVIDER,
            providerThreadId: state.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.turnInput.runOrdinal,
            failureItemOrdinal: failureOrdinal,
            status: "failed",
            failure,
            ...(failure.class === "usage_limit" ? { rateLimited: true } : {}),
            threadDisposition: disposition,
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver: OMP_PROVIDER,
            providerThreadId: state.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.turnInput.runOrdinal,
            status: interrupted ? "interrupted" : "completed",
            failure: null,
            threadDisposition: disposition,
          });
        }

        if (options.onUsageLimits !== undefined && disposition === "reusable") {
          yield* options.onUsageLimits().pipe(Effect.ignore, Effect.forkIn(scope));
        }
      });

      const handleEvent = Effect.fnUntraced(function* (event: OmpRpcRecord) {
        const type = recordString(event, "type");
        if (type === undefined) return;

        if (type === "extension_ui_request") {
          yield* handleExtensionUiRequest(event);
          return;
        }

        const state = threadState;
        const turn = state?.activeTurn ?? null;

        if (type === "agent_start") {
          if (turn !== null) {
            turn.turnStarted = true;
            yield* Deferred.succeed(turn.turnStartedDeferred, undefined);
          }
          return;
        }

        if (type === "message_start") {
          if (
            turn !== null &&
            recordString(recordField(event, "message"), "role") === "assistant"
          ) {
            turn.messageOrdinal += 1;
          }
          return;
        }

        if (type === "message_update") {
          if (turn === null) return;
          const update = recordField(event, "assistantMessageEvent");
          if (!Predicate.isObject(update)) return;
          const subType = recordString(update, "type");
          const contentIndex = recordNumber(update, "contentIndex") ?? 0;
          if (subType === "text_delta") {
            const delta = recordString(update, "delta") ?? "";
            if (delta.length === 0) return;
            const item = yield* streamItemFor(turn, "assistant_message", contentIndex);
            item.text += delta;
            yield* scheduleStreamFlush(turn, item);
          } else if (subType === "text_end") {
            const item = yield* streamItemFor(turn, "assistant_message", contentIndex);
            yield* completeStreamItem(turn, item, recordString(update, "content"));
          } else if (subType === "thinking_delta") {
            const delta = recordString(update, "delta") ?? "";
            if (delta.length === 0) return;
            const item = yield* streamItemFor(turn, "reasoning", contentIndex);
            item.text += delta;
            yield* scheduleStreamFlush(turn, item);
          } else if (subType === "thinking_end") {
            const item = yield* streamItemFor(turn, "reasoning", contentIndex);
            yield* completeStreamItem(turn, item, recordString(update, "content"));
          }
          return;
        }

        if (type === "message_end") {
          if (turn === null) return;
          const message = recordField(event, "message");
          if (recordString(message, "role") !== "assistant") return;
          const provider = recordString(message, "provider");
          const model = recordString(message, "model");
          if (provider !== undefined && model !== undefined) {
            turn.reportedModel = `${provider}/${model}`;
          }
          const usage = recordField(message, "usage");
          if (usage !== undefined) {
            addMessageUsage(turn, usage);
            yield* reportLiveUsage(turn, usage);
          }
          const content = recordField(message, "content");
          if (Array.isArray(content)) {
            for (const [index, block] of content.entries()) {
              const blockType = recordString(block, "type");
              if (blockType === "text") {
                const text = recordString(block, "text") ?? "";
                if (text.trim().length > 0) {
                  const item = yield* streamItemFor(turn, "assistant_message", index);
                  yield* completeStreamItem(turn, item, text);
                }
              } else if (blockType === "thinking") {
                const thinking = recordString(block, "thinking") ?? "";
                if (thinking.trim().length > 0) {
                  const item = yield* streamItemFor(turn, "reasoning", index);
                  yield* completeStreamItem(turn, item, thinking);
                }
              }
            }
          }
          const stopReason = recordString(message, "stopReason");
          if (stopReason === "error") {
            const errorMessage =
              recordString(message, "errorMessage") ?? "OMP provider turn failed.";
            turn.failure = classifyOmpFailure({ message: errorMessage });
          } else if (stopReason === "aborted") {
            turn.nativeAborted = true;
          }
          return;
        }

        if (type === "tool_execution_start") {
          if (turn !== null) yield* emitToolItem(turn, event, "start");
          return;
        }
        if (type === "tool_execution_update" || type === "tool_stream_update") {
          if (turn !== null) yield* emitToolItem(turn, event, "update");
          return;
        }
        if (type === "tool_execution_end") {
          if (turn !== null) yield* emitToolItem(turn, event, "end");
          return;
        }

        if (type === "subagent_lifecycle" || type === "subagent_progress") {
          if (turn === null) return;
          const subagentId =
            recordString(event, "subagentId") ??
            recordString(event, "id") ??
            recordString(recordField(event, "subagent"), "id");
          if (subagentId === undefined) return;
          const subagentPayload = recordField(event, "subagent");
          const existing = turn.openSubagents.get(subagentId);
          const title =
            recordString(event, "agent") ??
            recordString(subagentPayload, "agent") ??
            recordString(event, "title") ??
            existing?.title ??
            subagentId;
          const prompt =
            recordString(event, "task") ??
            recordString(event, "description") ??
            recordString(subagentPayload, "task") ??
            existing?.prompt ??
            "";
          const model =
            recordString(event, "model") ??
            recordString(subagentPayload, "model") ??
            existing?.model ??
            null;
          const status = mapOmpSubagentStatus(
            recordString(event, "status") ?? recordString(subagentPayload, "status"),
          );
          const progressText = recordString(event, "progress") ?? recordString(event, "summary");
          const resultText =
            recordString(event, "result") ??
            recordString(event, "error") ??
            recordString(event, "output");
          yield* emitSubagent(turn, subagentId, {
            parentToolCallId: existing?.parentToolCallId ?? recordString(event, "parentToolCallId"),
            title,
            prompt,
            model,
            status,
            ...(progressText === undefined ? {} : { progress: progressText.slice(0, 200) }),
            result: resultText !== undefined ? resultText.slice(0, 10_000) : null,
          });
          return;
        }

        if (type === "auto_compaction_start" || type === "manual_compaction_start") {
          if (turn === null) return;
          const startedAt = yield* DateTime.now;
          turn.activeCompaction = {
            nativeItemId: `compaction:${turn.providerTurn.id}:${turn.nextItemOrdinal}`,
            startedAt,
          };
          yield* emitCompaction(turn, turn.activeCompaction, "running");
          return;
        }

        if (type === "auto_compaction_end" || type === "manual_compaction_end") {
          if (turn === null || turn.activeCompaction === null) return;
          const compaction = turn.activeCompaction;
          turn.activeCompaction = null;
          const aborted = recordBoolean(event, "aborted") === true;
          const result = recordField(event, "result");
          const errorMessage = recordString(event, "errorMessage");
          const status = aborted
            ? "cancelled"
            : errorMessage !== undefined && recordBoolean(event, "skipped") !== true
              ? "failed"
              : "completed";
          const summary = recordString(result, "summary");
          const beforeTokenCount = nonNegativeInteger(result, "tokensBefore");
          const afterTokenCount = nonNegativeInteger(result, "tokensAfter");
          yield* emitCompaction(turn, compaction, status, {
            ...(summary === undefined ? {} : { summary }),
            ...(beforeTokenCount === undefined ? {} : { beforeTokenCount }),
            ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
          });
          return;
        }

        if (type === "auto_retry_start") {
          if (turn === null) return;
          const startedAt = yield* DateTime.now;
          const attempt = nonNegativeInteger(event, "attempt") ?? 1;
          const maxAttempts = nonNegativeInteger(event, "maxAttempts") ?? 3;
          const delayMs = nonNegativeInteger(event, "delayMs") ?? 1_000;
          const errorMessage = recordString(event, "errorMessage") ?? "Retrying provider request";
          const failure = classifyOmpFailure({ message: errorMessage, retryable: true });
          const retry: OrchestrationV2ProviderRetry = {
            attempt,
            maxAttempts,
            retryDelayMs: delayMs,
          };
          const retryItemId = `retry:${turn.providerTurn.id}:${turn.nextItemOrdinal}`;
          turn.activeProviderRetry = {
            retry,
            failure,
            startedAt,
            itemOrdinal: itemOrdinal(turn, retryItemId),
          };
          yield* emitProviderRetry(turn, turn.activeProviderRetry, "running", startedAt);
          return;
        }

        if (type === "auto_retry_end") {
          if (turn === null || turn.activeProviderRetry === null) return;
          const retryState = turn.activeProviderRetry;
          turn.activeProviderRetry = null;
          const succeeded = recordBoolean(event, "success") === true;
          const updatedAt = yield* DateTime.now;
          yield* emitProviderRetry(turn, retryState, succeeded ? "completed" : "failed", updatedAt);
          if (!succeeded) {
            const finalError = recordString(event, "finalError");
            if (finalError) {
              turn.failure = classifyOmpFailure({ message: finalError, retryable: false });
            }
          }
          return;
        }

        if (type === "command_output" || type === "notice") {
          if (turn === null) return;
          const message =
            recordString(event, "message") ??
            recordString(event, "output") ??
            recordString(event, "text");
          if (!message) return;
          const level = recordString(event, "level");
          yield* emitSystemNotice(
            turn,
            `notice:${turn.providerTurn.id}:${turn.nextItemOrdinal}`,
            message,
            level === "warning" || level === "error" ? level : "info",
          );
          return;
        }

        if (type === "extension_error") {
          if (turn === null) return;
          const emittedAt = yield* DateTime.now;
          const detail = recordString(event, "error")?.trim() ?? "OMP extension error.";
          const nativeItemId = `extension-error:${turn.providerTurn.id}:${turn.nextItemOrdinal}`;
          yield* emitItemNode(turn, nativeItemId, "system", "failed", emittedAt, emittedAt);
          yield* emit({
            type: "turn_item.updated",
            driver: OMP_PROVIDER,
            turnItem: {
              ...baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
              status: "failed",
              title: "OMP extension",
              completedAt: emittedAt,
              type: "error",
              failure: makeProviderFailure({
                message: detail,
                class: "provider_error",
                retryable: false,
              }),
            },
          });
          return;
        }

        if (type === "prompt_result") {
          if (state === null || turn === null) return;
          const id = recordString(event, "id");
          if (id !== undefined && turn.promptRequestId !== null && id !== turn.promptRequestId) {
            return;
          }
          const resultStatus = recordString(event, "status");
          if (resultStatus === "aborted") {
            turn.nativeAborted = true;
          } else if (resultStatus === "error") {
            const errObj = recordField(event, "error");
            const errorMessage =
              recordString(errObj, "message") ??
              recordString(event, "error") ??
              "OMP provider turn failed.";
            turn.failure = classifyOmpFailure({
              message: errorMessage,
              httpStatus: recordNumber(errObj, "httpStatus"),
              code: recordString(errObj, "code"),
              retryable: recordBoolean(errObj, "retryable"),
            });
          }
          if (recordBoolean(event, "sessionSettled") === true) {
            yield* finalizeTurn(state);
          } else {
            turn.awaitingSessionSettled = true;
          }
          return;
        }

        if (type === "agent_end") {
          if (state === null || turn === null) return;
          const messages = recordField(event, "messages");
          if (Array.isArray(messages)) {
            for (let i = messages.length - 1; i >= 0; i -= 1) {
              const msg = messages[i];
              if (recordString(msg, "role") !== "assistant") continue;
              const stopReason = recordString(msg, "stopReason");
              if (stopReason === "error" && turn.failure === null) {
                turn.failure = classifyOmpFailure({
                  message: recordString(msg, "errorMessage") ?? "OMP provider turn failed.",
                });
              } else if (stopReason === "aborted") {
                turn.nativeAborted = true;
              }
              break;
            }
          }
          if (
            recordBoolean(event, "awaitingAsyncWork") === true ||
            recordBoolean(event, "isTerminal") === false ||
            recordBoolean(event, "yielded") === false
          ) {
            turn.awaitingSessionSettled = true;
            return;
          }
          if (turn.awaitingSessionSettled) return;
          // Check OMP's live settled predicate so pending async subagents never close the turn early.
          const liveState = yield* connection
            .request({ type: "get_state" }, 2_000)
            .pipe(Effect.orElseSucceed(() => undefined));
          const pendingAsync = recordBoolean(liveState, "hasPendingAsyncWork") === true;
          const settledFlag = recordBoolean(liveState, "isSettled");
          const stillStreaming = recordBoolean(liveState, "isStreaming") === true;
          const stillCompacting = recordBoolean(liveState, "isCompacting") === true;
          if (pendingAsync || settledFlag === false || stillStreaming || stillCompacting) {
            turn.awaitingSessionSettled = true;
            return;
          }
          yield* finalizeTurn(state);
          return;
        }

        if (type === "session_settled" || type === "agent_settled") {
          if (state !== null && turn !== null) {
            yield* finalizeTurn(state);
          }
        }
      });

      // Pump OMP stdout events into T3's adapter event stream.
      yield* Stream.fromQueue(connection.events).pipe(
        Stream.runForEach((event) => sessionEventPermit.withPermits(1)(handleEvent(event))),
        Effect.matchCauseEffect({
          onFailure: (cause) =>
            sessionEventPermit.withPermits(1)(
              Effect.gen(function* () {
                const state = threadState;
                if (state?.activeTurn !== null && state?.activeTurn !== undefined) {
                  if (state.activeTurn.failure === null && !state.activeTurn.interrupted) {
                    state.activeTurn.failure = makeProviderFailure({
                      message: "OMP process exited unexpectedly during the active turn.",
                      class: "transport_error",
                      code: "process_exited",
                      retryable: true,
                      cause,
                    });
                  }
                  yield* finalizeTurn(state, {
                    readStats: false,
                    threadDisposition: "broken",
                    sendWireCancel: false,
                  });
                } else {
                  yield* cancelPendingPrompts(yield* DateTime.now, false);
                }
                if (closed || stopRequested) {
                  yield* updateProviderSession("stopped", null);
                  yield* Queue.end(events);
                } else {
                  yield* updateProviderSession("error", "OMP process closed unexpectedly.");
                  yield* Queue.fail(
                    events,
                    new ProviderAdapter.ProviderAdapterEventStreamError({
                      driver: OMP_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      cause: Cause.squash(cause),
                    }),
                  );
                }
              }),
            ),
          onSuccess: () =>
            sessionEventPermit.withPermits(1)(
              Effect.gen(function* () {
                const state = threadState;
                if (state?.activeTurn !== null && state?.activeTurn !== undefined) {
                  if (state.activeTurn.failure === null && !state.activeTurn.interrupted) {
                    state.activeTurn.failure = makeProviderFailure({
                      message: "OMP session closed before completing the turn.",
                      class: "transport_error",
                      code: "process_exited",
                      retryable: true,
                    });
                  }
                  yield* finalizeTurn(state, {
                    readStats: false,
                    threadDisposition: "broken",
                    sendWireCancel: false,
                  });
                } else {
                  yield* cancelPendingPrompts(yield* DateTime.now, false);
                }
                yield* updateProviderSession("stopped", null);
                yield* Queue.end(events);
              }),
            ),
        }),
        Effect.forkIn(scope),
      );

      const syncModelMetadataFromState = (stateData: unknown) => {
        const model = recordField(stateData, "model");
        const provider = recordString(model, "provider");
        const modelId = recordString(model, "id");
        if (provider !== undefined && modelId !== undefined) {
          baselineModel ??= { provider, modelId };
          const capacity = nonNegativeInteger(model, "contextWindow");
          if (capacity !== undefined && capacity > 0) {
            modelContextWindows.set(`${provider}/${modelId}`, capacity);
            contextWindow = capacity;
          }
        }
        const ctx = recordField(stateData, "contextUsage");
        const ctxWindow = nonNegativeInteger(ctx, "contextWindow");
        if (ctxWindow !== undefined && ctxWindow > 0) {
          contextWindow = ctxWindow;
        }
        const thinking =
          recordString(stateData, "configuredThinkingLevel") ??
          recordString(stateData, "thinkingLevel");
        if (thinking !== undefined) {
          baselineThinking ??= thinking;
        }
      };

      const loadAvailableModels = () =>
        connection.request({ type: "get_available_models" }, OMP_REQUEST_TIMEOUT_MS).pipe(
          Effect.tap((data) =>
            Effect.sync(() => {
              const models = recordField(data, "models");
              if (!Array.isArray(models)) return;
              discoveredModels = models;
              for (const model of models) {
                const provider = recordString(model, "provider");
                const id = recordString(model, "id");
                const cap = nonNegativeInteger(model, "contextWindow");
                if (provider !== undefined && id !== undefined && cap !== undefined && cap > 0) {
                  modelContextWindows.set(`${provider}/${id}`, cap);
                }
              }
            }),
          ),
          Effect.ignore,
        );

      const applySelection = Effect.fn("OmpAdapter.applySelection")(function* (
        selection: ModelSelection,
      ) {
        const targetModel = selection.model.trim() || OMP_INHERIT_MODEL_SLUG;
        if (targetModel !== appliedModel) {
          if (targetModel === OMP_INHERIT_MODEL_SLUG) {
            if (baselineModel !== null && appliedModel !== null) {
              yield* connection
                .request(
                  {
                    type: "set_model",
                    provider: baselineModel.provider,
                    modelId: baselineModel.modelId,
                  },
                  OMP_REQUEST_TIMEOUT_MS,
                )
                .pipe(Effect.ignore);
            }
          } else {
            if (discoveredModels === null) {
              yield* loadAvailableModels();
            }
            const parsed = resolveOmpModelSlug(targetModel, discoveredModels);
            if (parsed === null) {
              return yield* protocolError(
                `OMP model '${targetModel}' must use provider/model format`,
              );
            }
            const modelData = yield* connection
              .request(
                {
                  type: "set_model",
                  provider: parsed.provider,
                  modelId: parsed.modelId,
                },
                OMP_REQUEST_TIMEOUT_MS,
              )
              .pipe(
                Effect.mapError((cause) =>
                  protocolError(`Failed to select OMP model '${targetModel}'`, undefined, cause),
                ),
              );
            const cap =
              nonNegativeInteger(modelData, "contextWindow") ??
              modelContextWindows.get(targetModel);
            if (cap !== undefined && cap > 0) contextWindow = cap;
          }
          appliedModel = targetModel;
          sessionEntity = { ...sessionEntity, model: targetModel };
        }

        const thinking = getModelSelectionStringOptionValue(selection, "thinking");
        const desiredThinking =
          thinking !== undefined && isOmpThinkingLevel(thinking) ? thinking : baselineThinking;
        if (desiredThinking !== null && desiredThinking !== appliedThinking) {
          yield* connection
            .request({ type: "set_thinking_level", level: desiredThinking }, OMP_REQUEST_TIMEOUT_MS)
            .pipe(Effect.ignore);
          appliedThinking = desiredThinking;
        }
      });

      const readImageAttachments = Effect.fnUntraced(function* (
        attachments: ReadonlyArray<ChatAttachment>,
      ) {
        const images: Array<{
          readonly type: "image";
          readonly data: string;
          readonly mimeType: string;
        }> = [];
        for (const attachment of attachments) {
          if (attachment.type !== "image") continue;
          const filePath = host.resolveAttachmentPath(attachment);
          if (filePath === null) continue;
          const bytes = yield* fileSystem
            .readFile(filePath)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (bytes === undefined || bytes.byteLength === 0) continue;
          const mimeType = imageMimeTypeFromBytes(bytes) ?? attachment.mimeType;
          images.push({
            type: "image",
            data: Buffer.from(bytes).toString("base64"),
            mimeType,
          });
        }
        return images;
      });

      const registerThread = Effect.fn("OmpAdapter.registerThread")(function* (params: {
        readonly threadId: ProviderAdapter.ProviderAdapterEnsureThreadInput["threadId"];
        readonly existingProviderThread?: OrchestrationV2ProviderThread | undefined;
        readonly forceNewNativeThread?: boolean | undefined;
        readonly title?: string | undefined;
      }) {
        const stateData = yield* connection.request({ type: "get_state" }, OMP_SESSION_TIMEOUT_MS);
        syncModelMetadataFromState(stateData);

        let currentState = stateData;
        const existingNativeId = params.existingProviderThread?.nativeThreadRef?.nativeId;
        const currentNativeId =
          recordString(currentState, "sessionFile") ?? recordString(currentState, "sessionId");

        if (params.forceNewNativeThread === true) {
          yield* connection.request({ type: "new_session" }, OMP_SESSION_TIMEOUT_MS);
          currentState = yield* connection.request({ type: "get_state" }, OMP_SESSION_TIMEOUT_MS);
          syncModelMetadataFromState(currentState);
        } else if (
          existingNativeId !== undefined &&
          existingNativeId !== null &&
          existingNativeId !== currentNativeId
        ) {
          const isPath =
            existingNativeId.includes("/") ||
            existingNativeId.includes("\\") ||
            existingNativeId.endsWith(".jsonl");
          yield* connection.request(
            isPath
              ? { type: "switch_session", sessionPath: existingNativeId }
              : { type: "switch_session", sessionId: existingNativeId },
            OMP_SESSION_TIMEOUT_MS,
          );
          currentState = yield* connection.request({ type: "get_state" }, OMP_SESSION_TIMEOUT_MS);
          syncModelMetadataFromState(currentState);
        }

        if (params.title !== undefined && params.title.trim().length > 0) {
          yield* connection
            .request(
              { type: "set_session_name", name: params.title.trim() },
              OMP_REQUEST_TIMEOUT_MS,
            )
            .pipe(Effect.ignore);
        }

        const nativeId =
          recordString(currentState, "sessionFile") ??
          recordString(currentState, "sessionId") ??
          existingNativeId ??
          `omp-session:${input.providerSessionId}`;

        const timestamp = yield* DateTime.now;
        const providerThread: OrchestrationV2ProviderThread =
          params.existingProviderThread !== undefined
            ? {
                ...params.existingProviderThread,
                providerSessionId: input.providerSessionId,
                nativeThreadRef: providerRef(nativeId),
                status: "idle",
                updatedAt: timestamp,
              }
            : {
                id: idAllocator.derive.providerThread({
                  driver: OMP_PROVIDER,
                  providerInstanceId: options.instanceId,
                  nativeThreadId: nativeId,
                }),
                appThreadId: params.threadId,
                ownerNodeId: null,
                driver: OMP_PROVIDER,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                nativeThreadRef: providerRef(nativeId),
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [],
                createdAt: timestamp,
                updatedAt: timestamp,
              };

        threadState = {
          providerThread,
          activeTurn: threadState?.activeTurn ?? null,
        };
        yield* emit({
          type: "provider_thread.updated",
          driver: OMP_PROVIDER,
          providerThread,
        });
        return providerThread;
      });

      const readSnapshotForThread = Effect.fn("OmpAdapter.readSnapshotForThread")(function* (
        providerThread: OrchestrationV2ProviderThread,
      ): Effect.fn.Return<
        ProviderAdapter.ProviderAdapterThreadSnapshot,
        ProviderAdapter.ProviderAdapterReadThreadSnapshotError
      > {
        const data = yield* connection
          .request({ type: "get_messages" }, OMP_REQUEST_TIMEOUT_MS)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver: OMP_PROVIDER,
                  providerThreadId: providerThread.id,
                  cause,
                }),
            ),
          );
        const rawMessages = recordField(data, "messages");
        const messages: Array<OrchestrationV2ConversationMessage> = [];
        const fallbackNow = yield* DateTime.now;
        if (Array.isArray(rawMessages)) {
          for (const [index, entry] of rawMessages.entries()) {
            const role = recordString(entry, "role");
            if (role !== "user" && role !== "assistant") continue;
            const text = contentText(recordField(entry, "content"));
            const ts = recordNumber(entry, "timestamp");
            const createdAt =
              ts !== undefined && Number.isFinite(ts) ? DateTime.makeUnsafe(ts) : fallbackNow;
            messages.push({
              id: idAllocator.derive.messageFromProviderItem({
                driver: OMP_PROVIDER,
                nativeItemId: `snapshot:${providerThread.id}:${index}`,
              }),
              threadId: providerThread.appThreadId ?? input.threadId,
              runId: null,
              nodeId: null,
              role,
              text,
              attachments: [],
              streaming: false,
              createdBy: role === "user" ? "user" : "agent",
              creationSource: "provider",
              createdAt,
              updatedAt: createdAt,
            });
          }
        }
        return {
          providerThread,
          messages,
          runtimeRequests: Array.from(pendingPrompts.values()).map((p) => p.runtimeRequest),
        };
      });

      return {
        instanceId: options.instanceId,
        driver: OMP_PROVIDER,
        providerSessionId: input.providerSessionId,
        get providerSession() {
          return sessionEntity;
        },
        events: Stream.fromQueue(events),
        getModelContextWindow: (selection) => modelContextWindows.get(selection.model),
        ensureThread: Effect.fn("OmpAdapter.ensureThread")(function* (ensureInput) {
          return yield* registerThread({
            threadId: ensureInput.threadId,
            existingProviderThread: ensureInput.existingProviderThread,
            forceNewNativeThread: ensureInput.forceNewNativeThread,
            title: ensureInput.title,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: OMP_PROVIDER,
                  threadId: ensureInput.threadId,
                  cause,
                }),
            ),
          );
        }),
        resumeThread: Effect.fn("OmpAdapter.resumeThread")(function* (resumeInput) {
          return yield* registerThread({
            threadId:
              resumeInput.threadId ?? resumeInput.providerThread.appThreadId ?? input.threadId,
            existingProviderThread: resumeInput.providerThread,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: OMP_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: resumeInput.providerThread.id,
                  cause,
                }),
            ),
          );
        }),
        applyModelSelection: Effect.fn("OmpAdapter.applyModelSelection")(function* (applyInput) {
          yield* applySelection(applyInput.modelSelection);
        }),
        applyThreadTitle: Effect.fn("OmpAdapter.applyThreadTitle")(function* (titleInput) {
          yield* connection
            .request({ type: "set_session_name", name: titleInput.title }, OMP_REQUEST_TIMEOUT_MS)
            .pipe(Effect.ignore);
        }),
        startTurn: Effect.fn("OmpAdapter.startTurn")(function* (turnInput) {
          if (turnInput.runtimePolicy.interactionMode === "plan") {
            return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: OMP_PROVIDER,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              refusedBeforePrompt: true,
              cause: protocolError("OMP does not support dedicated Plan mode"),
            });
          }
          const state = threadState;
          if (state === null) {
            return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: OMP_PROVIDER,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              refusedBeforePrompt: true,
              cause: protocolError("OMP thread has not been registered"),
            });
          }
          if (state.activeTurn !== null) {
            return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: OMP_PROVIDER,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              refusedBeforePrompt: true,
              cause: protocolError("An OMP turn is already running", "previous_turn_active"),
            });
          }

          yield* applySelection(turnInput.modelSelection).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: OMP_PROVIDER,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  refusedBeforePrompt: true,
                  cause,
                }),
            ),
          );

          const promptText = providerMessageTextWithAttachmentPaths({
            text: turnInput.message.text,
            attachments: turnInput.message.attachments,
            resolveAttachmentPath: host.resolveAttachmentPath,
          });
          const images = yield* readImageAttachments(turnInput.message.attachments);
          const compactCommand = parseOmpCompactCommand(turnInput.message.text);

          // Run onPromptOffer right before anything is sent to OMP; a failure leaves the session clean.
          if (turnInput.onPromptOffer !== undefined) {
            yield* turnInput.onPromptOffer;
          }

          const startedAt = yield* DateTime.now;
          const providerTurnId = idAllocator.derive.providerTurn({
            driver: OMP_PROVIDER,
            nativeTurnId: `${turnInput.providerThread.id}:${turnInput.providerTurnOrdinal}:${turnInput.attemptId}`,
          });
          const providerTurn: OrchestrationV2ProviderTurn = {
            id: providerTurnId,
            providerThreadId: turnInput.providerThread.id,
            nodeId: turnInput.rootNodeId,
            runAttemptId: turnInput.attemptId,
            nativeTurnRef: providerRef(`omp-turn:${providerTurnId}`, "weak"),
            ordinal: turnInput.providerTurnOrdinal,
            status: "running",
            startedAt,
            completedAt: null,
          };

          const turnStartedDeferred = yield* Deferred.make<void>();
          const activeTurn: ActiveOmpTurn = {
            turnInput,
            providerTurn,
            startedAt,
            itemOrdinals: new Map(),
            nextItemOrdinal: 1,
            messageOrdinal: 0,
            streamItems: new Map(),
            toolArgs: new Map(),
            toolStartedAt: new Map(),
            openTools: new Map(),
            openSubagents: new Map(),
            commandOutputBytes: new Map(),
            turnStartedDeferred,
            turnStarted: false,
            promptRequestId: null,
            awaitingSessionSettled: false,
            interrupted: false,
            nativeAborted: false,
            lastLiveUsedTokens: null,
            lastMessageUsage: undefined,
            usage: { messages: 0, counted: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
            usedSubagents: false,
            activeCompaction: null,
            activeProviderRetry: null,
            failure: null,
            unreadSteers: [],
          };

          yield* sessionEventPermit.withPermits(1)(
            Effect.gen(function* () {
              state.activeTurn = activeTurn;
              yield* updateProviderThread(state, {
                status: "active",
                firstRunOrdinal: state.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
                lastRunOrdinal: turnInput.runOrdinal,
              });
              yield* updateProviderSession("running", null);
              yield* emit({
                type: "provider_turn.updated",
                driver: OMP_PROVIDER,
                threadId: turnInput.threadId,
                providerTurn,
              });
            }),
          );

          if (compactCommand !== null) {
            const compactRecord: OmpRpcRecord =
              compactCommand.customInstructions === undefined
                ? { type: "compact" }
                : { type: "compact", customInstructions: compactCommand.customInstructions };
            yield* connection.request(compactRecord, OMP_SESSION_TIMEOUT_MS).pipe(
              Effect.matchEffect({
                onFailure: (cause) =>
                  sessionEventPermit.withPermits(1)(
                    Effect.gen(function* () {
                      if (state.activeTurn !== activeTurn) return;
                      activeTurn.failure = classifyOmpFailure({
                        message: cause.message,
                        retryable: false,
                      });
                      yield* finalizeTurn(state);
                    }),
                  ),
                onSuccess: () =>
                  sessionEventPermit.withPermits(1)(
                    state.activeTurn === activeTurn ? finalizeTurn(state) : Effect.void,
                  ),
              }),
              Effect.forkIn(scope),
            );
            return;
          }

          const promptId = `t3-prompt-${nextPromptId++}`;
          activeTurn.promptRequestId = promptId;
          const promptRecord: OmpRpcRecord = {
            id: promptId,
            type: "prompt",
            message: promptText,
            ...(images.length > 0 ? { images } : {}),
          };

          // Await prompt acknowledgement asynchronously so prompt admission errors or local-only
          // slash commands (`agentInvoked: false`) settle the turn cleanly without blocking startTurn.
          yield* connection.request(promptRecord, OMP_REQUEST_TIMEOUT_MS).pipe(
            Effect.matchEffect({
              onFailure: (cause) =>
                sessionEventPermit.withPermits(1)(
                  Effect.gen(function* () {
                    if (state.activeTurn !== activeTurn) return;
                    activeTurn.failure = classifyOmpFailure({
                      message: cause.message,
                      retryable: false,
                    });
                    yield* finalizeTurn(state);
                  }),
                ),
              onSuccess: (data) =>
                sessionEventPermit.withPermits(1)(
                  Effect.gen(function* () {
                    if (state.activeTurn !== activeTurn) return;
                    activeTurn.turnStarted = true;
                    yield* Deferred.succeed(activeTurn.turnStartedDeferred, undefined);
                    if (recordBoolean(data, "agentInvoked") === false) {
                      yield* finalizeTurn(state);
                    }
                  }),
                ),
            }),
            Effect.forkIn(scope),
          );
        }),
        steerTurn: Effect.fn("OmpAdapter.steerTurn")(function* (steerInput) {
          const state = threadState;
          const turn = state?.activeTurn ?? null;
          if (state === null || turn === null) {
            return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
              driver: OMP_PROVIDER,
              providerThreadId: steerInput.providerThread.id,
              providerTurnId: steerInput.providerTurnId,
            });
          }
          const steerText = providerMessageTextWithAttachmentPaths({
            text: steerInput.message.text,
            attachments: steerInput.message.attachments,
            resolveAttachmentPath: host.resolveAttachmentPath,
          });
          const images = yield* readImageAttachments(steerInput.message.attachments);
          yield* connection
            .request(
              {
                type: "steer",
                message: steerText,
                ...(images.length > 0 ? { images } : {}),
              },
              OMP_REQUEST_TIMEOUT_MS,
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver: OMP_PROVIDER,
                    providerThreadId: steerInput.providerThread.id,
                    providerTurnId: steerInput.providerTurnId,
                    cause,
                  }),
              ),
            );
          turn.unreadSteers.push(steerInput.message.messageId);
          yield* emitSteerStatus(turn, steerInput.message.messageId, "pending");
        }),
        interruptTurn: Effect.fn("OmpAdapter.interruptTurn")(function* (interruptInput) {
          const state = threadState;
          const turn = state?.activeTurn ?? null;
          if (state === null || turn === null) {
            if (interruptInput.requestRuntimeRestart === true) {
              stopRequested = true;
              yield* connection.terminate;
            }
            return;
          }
          turn.interrupted = true;
          // Gate abort on OMP's turn-started signal so Early Stop is never dropped before prompt admission.
          if (!turn.turnStarted) {
            yield* Deferred.await(turn.turnStartedDeferred).pipe(
              Effect.timeoutOption(Duration.millis(OMP_TURN_START_ABORT_WAIT_MS)),
            );
          }
          yield* connection.request({ type: "abort" }, OMP_REQUEST_TIMEOUT_MS).pipe(Effect.ignore);
          if (interruptInput.requestRuntimeRestart === true) {
            stopRequested = true;
            yield* sessionEventPermit.withPermits(1)(
              state.activeTurn === turn
                ? finalizeTurn(state, { readStats: false, threadDisposition: "broken" })
                : Effect.void,
            );
            yield* connection.terminate;
          }
        }),
        stopSubagent: Effect.fn("OmpAdapter.stopSubagent")(function* (stopInput) {
          yield* connection
            .request(
              { type: "cancel_subagent", subagentId: stopInput.nativeTaskId },
              OMP_REQUEST_TIMEOUT_MS,
            )
            .pipe(Effect.ignore);
        }),
        respondToRuntimeRequest: Effect.fn("OmpAdapter.respondToRuntimeRequest")(
          function* (responseInput) {
            const key = String(responseInput.requestId);
            const pending = pendingPrompts.get(key);
            if (pending === undefined) {
              return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                driver: OMP_PROVIDER,
                requestId: responseInput.requestId,
                cause: protocolError("No pending OMP runtime request matches this id"),
              });
            }
            pendingPrompts.delete(key);
            if (responseInput.decision === "acceptForSession") {
              sessionApprovals.add(pending.approvalKey);
            }
            const payload = ompUiResponse(pending, responseInput.decision, responseInput.answers);
            yield* connection
              .send({
                type: "extension_ui_response",
                id: pending.nativeRequestId,
                ...payload,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                      driver: OMP_PROVIDER,
                      requestId: responseInput.requestId,
                      cause,
                    }),
                ),
              );

            const resolvedAt = yield* DateTime.now;
            const declined =
              responseInput.decision === "decline" ||
              responseInput.decision === "cancel" ||
              payload["cancelled"] === true;
            const resolvedStatus = declined ? "cancelled" : "completed";
            const requestStatus =
              responseInput.decision === "cancel" || payload["cancelled"] === true
                ? "cancelled"
                : "resolved";

            yield* sessionEventPermit.withPermits(1)(
              Effect.gen(function* () {
                pending.runtimeRequest = {
                  ...pending.runtimeRequest,
                  status: requestStatus,
                  resolvedAt,
                };
                yield* emit({
                  type: "runtime_request.updated",
                  driver: OMP_PROVIDER,
                  threadId: pending.node.threadId,
                  runtimeRequest: pending.runtimeRequest,
                });
                yield* emit({
                  type: "node.updated",
                  driver: OMP_PROVIDER,
                  node: { ...pending.node, status: resolvedStatus, completedAt: resolvedAt },
                });
                yield* emit({
                  type: "turn_item.updated",
                  driver: OMP_PROVIDER,
                  turnItem: {
                    ...pending.turnItem,
                    status: resolvedStatus,
                    completedAt: resolvedAt,
                    updatedAt: resolvedAt,
                  },
                });
              }),
            );
          },
        ),
        readThreadSnapshot: Effect.fn("OmpAdapter.readThreadSnapshot")(function* (snapshotInput) {
          return yield* readSnapshotForThread(snapshotInput.providerThread);
        }),
        forkThread: Effect.fn("OmpAdapter.forkThread")(function* (forkInput) {
          const boundaryTurn =
            forkInput.providerTurnId === undefined
              ? undefined
              : forkInput.sourceProviderTurns?.find((turn) => turn.id === forkInput.providerTurnId);
          const entryId =
            boundaryTurn?.nativeTurnRef?.strength === "strong"
              ? (boundaryTurn.nativeTurnRef.nativeId ?? undefined)
              : undefined;
          const forkResult = yield* connection
            .request(
              entryId === undefined ? { type: "fork" } : { type: "fork", entryId },
              OMP_SESSION_TIMEOUT_MS,
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterForkThreadError({
                    driver: OMP_PROVIDER,
                    providerThreadId: forkInput.sourceProviderThread.id,
                    cause,
                  }),
              ),
            );
          if (recordBoolean(forkResult, "cancelled") === true) {
            return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
              driver: OMP_PROVIDER,
              providerThreadId: forkInput.sourceProviderThread.id,
              cause: protocolError("OMP cancelled the thread fork"),
            });
          }
          const stateData = yield* connection
            .request({ type: "get_state" }, OMP_REQUEST_TIMEOUT_MS)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterForkThreadError({
                    driver: OMP_PROVIDER,
                    providerThreadId: forkInput.sourceProviderThread.id,
                    cause,
                  }),
              ),
            );
          const nativeId =
            recordString(stateData, "sessionFile") ??
            recordString(stateData, "sessionId") ??
            `omp-fork:${forkInput.targetThreadId}`;
          const createdAt = yield* DateTime.now;
          const forkedProviderThread: OrchestrationV2ProviderThread = {
            id: idAllocator.derive.providerThread({
              driver: OMP_PROVIDER,
              providerInstanceId: options.instanceId,
              nativeThreadId: nativeId,
            }),
            appThreadId: forkInput.targetThreadId,
            ownerNodeId: forkInput.ownerNodeId ?? null,
            driver: OMP_PROVIDER,
            providerInstanceId: options.instanceId,
            providerSessionId: input.providerSessionId,
            nativeThreadRef: providerRef(nativeId),
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            pendingBackgroundTasks: [],
            forkedFrom: {
              providerThreadId: forkInput.sourceProviderThread.id,
              ...(forkInput.providerTurnId === undefined
                ? {}
                : { providerTurnId: forkInput.providerTurnId }),
            },
            createdAt,
            updatedAt: createdAt,
          };
          threadState = {
            providerThread: forkedProviderThread,
            activeTurn: null,
          };
          yield* emit({
            type: "provider_thread.updated",
            driver: OMP_PROVIDER,
            providerThread: forkedProviderThread,
          });
          return forkedProviderThread;
        }),
        rollbackThread: Effect.fn("OmpAdapter.rollbackThread")(function* (rollbackInput) {
          if (rollbackInput.target.type === "thread_start") {
            yield* connection.request({ type: "new_session" }, OMP_SESSION_TIMEOUT_MS).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRollbackThreadError({
                    driver: OMP_PROVIDER,
                    providerThreadId: rollbackInput.providerThread.id,
                    checkpointId: rollbackInput.target.checkpointId,
                    cause,
                  }),
              ),
            );
          } else {
            const targetRef = rollbackInput.target.providerTurn.nativeTurnRef;
            if (targetRef?.strength !== "strong" || targetRef.nativeId === null) {
              return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
                driver: OMP_PROVIDER,
                providerThreadId: rollbackInput.providerThread.id,
                checkpointId: rollbackInput.target.checkpointId,
                cause: protocolError("OMP turn has no native entry id to roll back to"),
              });
            }
            const navResult = yield* connection
              .request(
                { type: "navigate_tree", entryId: targetRef.nativeId },
                OMP_SESSION_TIMEOUT_MS,
              )
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterRollbackThreadError({
                      driver: OMP_PROVIDER,
                      providerThreadId: rollbackInput.providerThread.id,
                      checkpointId: rollbackInput.target.checkpointId,
                      cause,
                    }),
                ),
              );
            if (recordBoolean(navResult, "cancelled") === true) {
              return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
                driver: OMP_PROVIDER,
                providerThreadId: rollbackInput.providerThread.id,
                checkpointId: rollbackInput.target.checkpointId,
                cause: protocolError("OMP cancelled the conversation rollback"),
              });
            }
          }

          const stateData = yield* connection
            .request({ type: "get_state" }, OMP_REQUEST_TIMEOUT_MS)
            .pipe(Effect.orElseSucceed(() => undefined));
          const nativeId =
            recordString(stateData, "sessionFile") ??
            recordString(stateData, "sessionId") ??
            rollbackInput.providerThread.nativeThreadRef?.nativeId;
          const updatedAt = yield* DateTime.now;
          const updatedThread: OrchestrationV2ProviderThread = {
            ...rollbackInput.providerThread,
            ...(nativeId === undefined || nativeId === null
              ? {}
              : { nativeThreadRef: providerRef(nativeId) }),
            status: "idle",
            updatedAt,
          };
          if (threadState !== null) {
            threadState.providerThread = updatedThread;
          }
          yield* emit({
            type: "provider_thread.updated",
            driver: OMP_PROVIDER,
            providerThread: updatedThread,
          });
          return yield* readSnapshotForThread(updatedThread).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver: OMP_PROVIDER,
                  providerThreadId: rollbackInput.providerThread.id,
                  checkpointId: rollbackInput.target.checkpointId,
                  cause,
                }),
            ),
          );
        }),
      } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
    }),
  });
});

export type OmpAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;

export const OmpAdapterDriver: ProviderAdapterDriver<OmpSettings, OmpAdapterDriverEnv> = {
  create: Effect.fn("OmpAdapterDriver.create")(
    function* (input: ProviderAdapterDriverCreateInput<OmpSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      return yield* makeOmpAdapter({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: OMP_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create OMP adapter.",
              cause,
            }),
        ),
      ),
  ),
};
