// OMP frames are LF-delimited JSONL (with optional protocol-v2 base64 rpc_chunk reassembly up to 64 MiB).
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

export const MAX_OMP_REASSEMBLED_FRAME_BYTES = 64 * 1024 * 1024;
const DROPPED_RECORD_HEAD_CHARS = 256;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const STDOUT_CLOSE_DIAGNOSIS_TIMEOUT = Duration.millis(250);
const TERMINATION_GRACE = Duration.seconds(1);
const TERMINATION_POLL_INTERVAL = Duration.millis(20);
const OMP_ERROR_DETAIL_MAX_CHARS = 240;

export class OmpRpcError extends Schema.TaggedError<OmpRpcError>()("OmpRpcError", {
  operation: Schema.String,
  code: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `OMP RPC ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
  }
}

export class OmpRpcTimeoutError extends Schema.TaggedError<OmpRpcTimeoutError>()(
  "OmpRpcTimeoutError",
  {
    operation: Schema.String,
    timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  },
) {
  override get message(): string {
    return `OMP RPC ${this.operation} failed: timed out after ${this.timeoutMs}ms.`;
  }
}

export type OmpRpcRecord = Record<string, unknown>;

export interface OmpReadyFrame {
  readonly protocolVersion: number;
  readonly supportedProtocolVersions: ReadonlyArray<number>;
  readonly maxFrameBytes: number;
  readonly maxReassembledFrameBytes: number;
  readonly supportsBashExcludeFromContext: boolean;
}

export function ompRecordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

export function ompRecordString(input: unknown, key: string): string | undefined {
  const value = ompRecordField(input, key);
  return Predicate.isString(value) ? value : undefined;
}

export function ompRecordNumber(input: unknown, key: string): number | undefined {
  const value = ompRecordField(input, key);
  return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
}

export function ompRecordBoolean(input: unknown, key: string): boolean | undefined {
  const value = ompRecordField(input, key);
  return Predicate.isBoolean(value) ? value : undefined;
}

/**
 * OMP provider names and model ids can both contain "/" (e.g. provider "stencil",
 * id "anthropic/claude-fable-5-2"). Match against reported `{ provider, id }` pairs first.
 */
export function findReportedOmpModel(
  slug: string,
  reportedModels: unknown,
): { readonly provider: string; readonly modelId: string } | undefined {
  if (!Array.isArray(reportedModels)) return undefined;
  for (const model of reportedModels) {
    const provider = ompRecordString(model, "provider");
    const modelId = ompRecordString(model, "id");
    if (provider !== undefined && modelId !== undefined && `${provider}/${modelId}` === slug) {
      return { provider, modelId };
    }
  }
  return undefined;
}

export function resolveOmpModelSlug(
  slug: string,
  reportedModels: unknown,
): { readonly provider: string; readonly modelId: string } | null {
  const reported = findReportedOmpModel(slug, reportedModels);
  if (reported !== undefined) return reported;
  const separator = slug.indexOf("/");
  if (separator <= 0 || separator === slug.length - 1) return null;
  return { provider: slug.slice(0, separator), modelId: slug.slice(separator + 1) };
}

export interface OmpRpcSpawnOptions {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly hold?: ((pid: number) => Effect.Effect<void>) | undefined;
  readonly maxFrameBytes?: number | undefined;
}

export interface OmpRpcConnection {
  readonly send: (record: OmpRpcRecord) => Effect.Effect<void, OmpRpcError>;
  readonly request: (
    record: OmpRpcRecord,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, OmpRpcError | OmpRpcTimeoutError>;
  readonly events: Queue.Queue<OmpRpcRecord, OmpRpcError>;
  readonly awaitReady: (
    timeoutMs?: number,
  ) => Effect.Effect<OmpReadyFrame | undefined, OmpRpcError>;
  readonly latestCommands: Effect.Effect<ReadonlyArray<unknown> | undefined>;
  readonly exited: Effect.Effect<number, OmpRpcError>;
  readonly terminate: Effect.Effect<void>;
}

interface PendingOmpRequest {
  readonly operation: string;
  readonly deferred: Deferred.Deferred<unknown, OmpRpcError>;
}

interface DroppedOmpRecord {
  readonly length: number;
  readonly head: string;
}

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeJsonLine = Schema.decodeSync(UnknownFromJsonString);
const encodeJsonLine = Schema.encodeSync(UnknownFromJsonString);

function parseOmpRecord(line: string): OmpRpcRecord | undefined {
  try {
    const parsed: unknown = decodeJsonLine(line);
    return Predicate.isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function parseOmpReadyFrame(record: OmpRpcRecord): OmpReadyFrame | undefined {
  if (record["type"] !== "ready") return undefined;
  const protocolVersion = ompRecordNumber(record, "protocolVersion") ?? 1;
  const rawSupported = record["supportedProtocolVersions"];
  const supportedProtocolVersions = Array.isArray(rawSupported)
    ? rawSupported.filter((version): version is number => typeof version === "number")
    : [protocolVersion];
  const maxFrameBytes = ompRecordNumber(record, "maxFrameBytes") ?? 1024 * 1024;
  const maxReassembledFrameBytes =
    ompRecordNumber(record, "maxReassembledFrameBytes") ?? MAX_OMP_REASSEMBLED_FRAME_BYTES;
  const supportsBashExcludeFromContext =
    ompRecordBoolean(record, "supportsBashExcludeFromContext") ?? false;
  return {
    protocolVersion,
    supportedProtocolVersions,
    maxFrameBytes,
    maxReassembledFrameBytes,
    supportsBashExcludeFromContext,
  };
}

function summarizeOmpError(error: unknown): string {
  const text = typeof error === "string" ? error : JSON.stringify(error);
  if (text === undefined) return "unknown error";
  return text.length > OMP_ERROR_DETAIL_MAX_CHARS
    ? `${text.slice(0, OMP_ERROR_DETAIL_MAX_CHARS)}…`
    : text;
}

function describeOmpStdoutClosure(exitCode: number | undefined): string {
  if (exitCode === undefined || !Number.isFinite(exitCode)) {
    return "omp process closed stdout";
  }
  return `omp process exited with code ${exitCode}`;
}

export function makeOmpJsonlFramer(maxRecordChars = MAX_OMP_REASSEMBLED_FRAME_BYTES) {
  let buffer = "";
  let dropping = false;
  return (chunk: string) => {
    const lines: string[] = [];
    const dropped: DroppedOmpRecord[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        if (buffer.length + end - start > maxRecordChars) {
          const head =
            buffer.slice(0, DROPPED_RECORD_HEAD_CHARS) +
            chunk.slice(start, start + Math.max(0, DROPPED_RECORD_HEAD_CHARS - buffer.length));
          dropped.push({ length: buffer.length + end - start, head });
          buffer = "";
          dropping = true;
        } else {
          buffer += chunk.slice(start, end);
        }
      }
      if (newline < 0) break;
      if (!dropping && buffer.length > 0) {
        lines.push(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      }
      buffer = "";
      dropping = false;
      start = newline + 1;
    }
    return { lines, dropped };
  };
}

interface ChunkAssembly {
  readonly chunkId: string;
  readonly count: number;
  readonly byteLength: number;
  nextIndex: number;
  accumulatedBytes: number;
  readonly buffers: Array<Buffer>;
}

/**
 * Reassembles protocol-v2 `rpc_chunk` frames into logical JSON objects while validating
 * sequence integrity and enforcing the 64 MiB reassembly cap.
 */
export function makeOmpFrameAssembler(maxReassembledBytes = MAX_OMP_REASSEMBLED_FRAME_BYTES) {
  let active: ChunkAssembly | null = null;
  let effectiveLimit = maxReassembledBytes;
  const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

  return {
    setMaxBytes(limit: number) {
      if (Number.isFinite(limit) && limit > 0) {
        effectiveLimit = Math.min(MAX_OMP_REASSEMBLED_FRAME_BYTES, Math.trunc(limit));
      }
    },
    push(
      record: OmpRpcRecord,
    ):
      | { readonly kind: "record"; readonly record: OmpRpcRecord }
      | { readonly kind: "pending" }
      | { readonly kind: "error"; readonly detail: string } {
      if (record["type"] !== "rpc_chunk") {
        if (active !== null) {
          active = null;
          return { kind: "error", detail: "Interrupted rpc_chunk sequence" };
        }
        return { kind: "record", record };
      }

      const chunkId = ompRecordString(record, "chunkId");
      const index = ompRecordNumber(record, "index");
      const count = ompRecordNumber(record, "count");
      const byteLength = ompRecordNumber(record, "byteLength");
      const data = ompRecordString(record, "data");
      if (
        chunkId === undefined ||
        index === undefined ||
        count === undefined ||
        byteLength === undefined ||
        data === undefined ||
        !Number.isInteger(index) ||
        !Number.isInteger(count) ||
        !Number.isInteger(byteLength) ||
        count <= 0 ||
        index < 0 ||
        index >= count ||
        byteLength < 0 ||
        byteLength > effectiveLimit
      ) {
        active = null;
        return { kind: "error", detail: "Malformed rpc_chunk metadata or size limit exceeded" };
      }

      if (active === null) {
        if (index !== 0) {
          return { kind: "error", detail: "Unexpected rpc_chunk start index" };
        }
        active = {
          chunkId,
          count,
          byteLength,
          nextIndex: 0,
          accumulatedBytes: 0,
          buffers: [],
        };
      } else if (
        active.chunkId !== chunkId ||
        active.count !== count ||
        active.byteLength !== byteLength ||
        active.nextIndex !== index
      ) {
        active = null;
        return { kind: "error", detail: "Out-of-order or interleaved rpc_chunk frame" };
      }

      const decodedChunk = Buffer.from(data, "base64");
      active.accumulatedBytes += decodedChunk.byteLength;
      if (active.accumulatedBytes > effectiveLimit || active.accumulatedBytes > active.byteLength) {
        active = null;
        return { kind: "error", detail: "Reassembled rpc_chunk payload exceeded byte limit" };
      }
      active.buffers.push(decodedChunk);
      active.nextIndex += 1;

      if (active.nextIndex < active.count) {
        return { kind: "pending" };
      }

      const finished = active;
      active = null;
      if (finished.accumulatedBytes !== finished.byteLength) {
        return { kind: "error", detail: "Reassembled rpc_chunk byteLength mismatch" };
      }
      try {
        const text = utf8Decoder.decode(Buffer.concat(finished.buffers));
        const parsed = parseOmpRecord(text);
        if (parsed === undefined) {
          return { kind: "error", detail: "Reassembled rpc_chunk is not a JSON object" };
        }
        return { kind: "record", record: parsed };
      } catch {
        return { kind: "error", detail: "Reassembled rpc_chunk is not valid UTF-8 JSON" };
      }
    },
  };
}

const DROPPED_RESPONSE_ID = /^\{"id":"([^"\\]*)","type":"response"/;

function droppedResponseId(record: DroppedOmpRecord): string | undefined {
  return DROPPED_RESPONSE_ID.exec(record.head)?.[1];
}

const terminateOmpProcess = Effect.fn("OmpRpc.terminateOmpProcess")(function* (
  kill: (signal: NodeJS.Signals) => boolean,
  hasExited: () => boolean,
  groupGone: () => boolean,
) {
  if (hasExited()) return;
  if (!kill("SIGTERM")) return;
  yield* Effect.sleep(TERMINATION_POLL_INTERVAL).pipe(
    Effect.repeat({ until: groupGone }),
    Effect.timeoutOption(TERMINATION_GRACE),
  );
  if (hasExited()) return;
  kill("SIGKILL");
});

export const makeOmpRpcConnection = Effect.fnUntraced(function* (options: OmpRpcSpawnOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;
  const maxFrameChars = options.maxFrameBytes ?? MAX_OMP_REASSEMBLED_FRAME_BYTES;

  const spawnCommand = yield* resolveSpawnCommand(options.command, [...options.args], {
    env: options.env,
  }).pipe(Effect.mapError((cause) => new OmpRpcError({ operation: "spawn", cause })));

  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: options.env,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
        stdin: { stream: "pipe", endOnDone: false },
      }),
    )
    .pipe(Effect.mapError((cause) => new OmpRpcError({ operation: "spawn", cause })));

  let childExited = false;
  let diagnosingStdoutClose = false;

  const killProcessGroup = (signal: NodeJS.Signals): boolean => {
    try {
      if (platform === "win32") {
        process.kill(Number(child.pid), signal);
      } else {
        signalProcessGroup(Number(child.pid), signal);
      }
      return true;
    } catch {
      return false;
    }
  };

  const hasExited = (): boolean => {
    if (childExited) return true;
    try {
      if (platform === "win32") process.kill(Number(child.pid), 0);
      else signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch {
      return true;
    }
  };

  const processGroupGone = (): boolean => {
    try {
      signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch (cause) {
      return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
    }
  };

  // Windows process.kill leaves child trees and inherited pipes open; taskkill /T reaps the tree.
  const terminateWindowsTree = Effect.gen(function* () {
    if (hasExited()) return;
    const taskkill = yield* spawner.spawn(
      ChildProcess.make(windowsSystem32Path(yield* HostProcess.Environment, "taskkill.exe"), [
        "/PID",
        String(child.pid),
        "/T",
        "/F",
      ]),
    );
    yield* taskkill.exitCode;
  }).pipe(Effect.scoped, Effect.ignore);

  const terminateProcess =
    platform === "win32"
      ? terminateWindowsTree
      : terminateOmpProcess(killProcessGroup, hasExited, processGroupGone);

  yield* Scope.addFinalizer(scope, terminateProcess.pipe(Effect.ignore, Effect.uninterruptible));
  if (options.hold !== undefined) yield* options.hold(Number(child.pid));

  const pendingRequests = new Map<string, PendingOmpRequest>();
  const events = yield* Queue.unbounded<OmpRpcRecord, OmpRpcError>();
  const outgoing = yield* Queue.unbounded<Uint8Array, OmpRpcError>();
  const transportDown = yield* Deferred.make<never, OmpRpcError>();
  const readyDeferred = yield* Deferred.make<OmpReadyFrame, OmpRpcError>();
  const latestCommandsRef = yield* Ref.make<ReadonlyArray<unknown> | undefined>(undefined);
  const exitDeferred = yield* Deferred.make<number, OmpRpcError>();
  const assembler = makeOmpFrameAssembler(maxFrameChars);
  let nextRequestId = 0;

  const failTransport = Effect.fn("OmpRpc.failTransport")(function* (error: OmpRpcError) {
    const claimed = yield* Deferred.fail(transportDown, error);
    if (!claimed) return;
    yield* Deferred.fail(readyDeferred, error);
    for (const [key, pending] of pendingRequests) {
      pendingRequests.delete(key);
      yield* Deferred.fail(pending.deferred, error);
    }
    yield* Queue.fail(outgoing, error);
    yield* Queue.fail(events, error);
  });

  const routeDroppedRecords = Effect.fnUntraced(function* (
    dropped: ReadonlyArray<DroppedOmpRecord>,
  ) {
    for (const record of dropped) {
      yield* Effect.logWarning("Dropping oversized omp stdout record.", {
        recordLength: record.length,
        maxRecordLength: maxFrameChars,
      });
      const id = droppedResponseId(record);
      const pending = id === undefined ? undefined : pendingRequests.get(id);
      if (id === undefined || pending === undefined) continue;
      pendingRequests.delete(id);
      yield* Deferred.fail(
        pending.deferred,
        new OmpRpcError({
          operation: pending.operation,
          detail: `response is larger than the ${maxFrameChars}-character limit`,
        }),
      );
    }
  });

  // Streaming deltas and protocol frames stay untraced to avoid a span per token.
  const routeRecord = Effect.fnUntraced(function* (rawRecord: OmpRpcRecord) {
    const assembled = assembler.push(rawRecord);
    if (assembled.kind === "pending") return;
    if (assembled.kind === "error") {
      yield* Effect.logWarning("OMP RPC frame reassembly failed.", {
        detail: assembled.detail,
      });
      return;
    }
    const record = assembled.record;

    const readyFrame = parseOmpReadyFrame(record);
    if (readyFrame !== undefined) {
      assembler.setMaxBytes(readyFrame.maxReassembledFrameBytes);
      yield* Deferred.succeed(readyDeferred, readyFrame);
      yield* Queue.offer(events, record);
      return;
    }

    if (record["type"] === "available_commands_update" && Array.isArray(record["commands"])) {
      yield* Ref.set(latestCommandsRef, record["commands"]);
      yield* Queue.offer(events, record);
      return;
    }

    if (record["type"] === "response" && typeof record["id"] === "string") {
      const pending = pendingRequests.get(record["id"]);
      if (pending !== undefined) {
        pendingRequests.delete(record["id"]);
        if (record["success"] === true) {
          yield* Deferred.succeed(pending.deferred, record["data"]);
        } else {
          const code = ompRecordString(record, "code");
          yield* Deferred.fail(
            pending.deferred,
            new OmpRpcError({
              operation: String(record["command"] ?? pending.operation),
              ...(code === undefined ? {} : { code }),
              detail: summarizeOmpError(record["error"]),
              ...(record["error"] === undefined ? {} : { cause: record["error"] }),
            }),
          );
        }
        return;
      }
    }

    yield* Queue.offer(events, record);
  });

  yield* child.exitCode.pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        Deferred.fail(exitDeferred, new OmpRpcError({ operation: "exit", cause })),
      onSuccess: (code) =>
        Effect.suspend(() => {
          childExited = true;
          return Deferred.succeed(exitDeferred, Number(code));
        }),
    }),
    Effect.forkIn(scope),
  );

  const stderrFiber = yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      chunk.trim().length === 0
        ? Effect.void
        : Effect.logDebug("omp stderr", { stderrLength: chunk.length }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  yield* Effect.gen(function* () {
    const frame = makeOmpJsonlFramer(maxFrameChars);
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          const { lines, dropped } = frame(chunk);
          yield* routeDroppedRecords(dropped);
          for (const line of lines) {
            const record = parseOmpRecord(line);
            if (record === undefined) {
              yield* Effect.logDebug("Dropping non-JSON omp stdout line.", {
                lineLength: line.length,
              });
              continue;
            }
            yield* routeRecord(record);
          }
        }),
      ),
    );
    const flushed = frame("\n");
    yield* routeDroppedRecords(flushed.dropped);
    for (const line of flushed.lines) {
      const trailing = parseOmpRecord(line);
      if (trailing !== undefined) yield* routeRecord(trailing);
    }
  }).pipe(
    Effect.matchCauseEffect({
      onFailure: (cause) => failTransport(new OmpRpcError({ operation: "read", cause })),
      onSuccess: Effect.fnUntraced(function* () {
        diagnosingStdoutClose = true;
        let exitCode: number | undefined;
        yield* Deferred.await(exitDeferred).pipe(
          Effect.tap((code) => {
            exitCode = code;
            return code === 0 ? Effect.void : Fiber.await(stderrFiber);
          }),
          Effect.ignore,
          Effect.timeoutOption(STDOUT_CLOSE_DIAGNOSIS_TIMEOUT),
          Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
        );
        return yield* failTransport(
          new OmpRpcError({
            operation: "read",
            detail: describeOmpStdoutClosure(exitCode),
          }),
        );
      }),
    }),
    Effect.forkIn(scope),
  );

  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catchCause((cause) =>
      diagnosingStdoutClose
        ? Effect.void
        : failTransport(new OmpRpcError({ operation: "write", cause })),
    ),
    Effect.forkIn(scope),
  );

  const send = Effect.fnUntraced(function* (
    record: OmpRpcRecord,
  ): Effect.fn.Return<void, OmpRpcError> {
    const accepted = yield* Queue.offer(
      outgoing,
      new TextEncoder().encode(`${encodeJsonLine(record)}\n`),
    );
    if (!accepted) {
      return yield* Deferred.await(transportDown);
    }
  });

  const request = Effect.fn("OmpRpc.request")(function* (
    record: OmpRpcRecord,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Effect.fn.Return<unknown, OmpRpcError | OmpRpcTimeoutError> {
    const callerId = ompRecordString(record, "id");
    const id = callerId !== undefined && callerId.length > 0 ? callerId : `t3-${nextRequestId++}`;
    const deferred = yield* Deferred.make<unknown, OmpRpcError>();
    const operation = String(record["type"] ?? "request");
    pendingRequests.set(id, { operation, deferred });
    yield* send({ ...record, id }).pipe(
      Effect.tapError(() => Effect.sync(() => pendingRequests.delete(id))),
    );
    return yield* Effect.raceFirst(Deferred.await(deferred), Deferred.await(transportDown)).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          Effect.fail(
            new OmpRpcTimeoutError({
              operation,
              timeoutMs,
            }),
          ),
      }),
      Effect.onInterrupt(() => Effect.sync(() => pendingRequests.delete(id))),
      Effect.onError(() => Effect.sync(() => pendingRequests.delete(id))),
    );
  });

  const awaitReady = Effect.fn("OmpRpc.awaitReady")(function* (
    timeoutMs = 5_000,
  ): Effect.fn.Return<OmpReadyFrame | undefined, OmpRpcError> {
    return yield* Deferred.await(readyDeferred).pipe(
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.map((option) => (option._tag === "Some" ? option.value : undefined)),
    );
  });

  return {
    send,
    request,
    events,
    awaitReady,
    latestCommands: Ref.get(latestCommandsRef),
    exited: Deferred.await(exitDeferred),
    terminate: failTransport(
      new OmpRpcError({ operation: "terminate", detail: "omp process was stopped" }),
    ).pipe(Effect.andThen(terminateProcess), Effect.ignore, Effect.uninterruptible),
  } satisfies OmpRpcConnection;
});
