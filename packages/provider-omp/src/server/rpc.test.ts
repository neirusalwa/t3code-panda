import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeFakeChildHandle } from "./fakeOmp.testkit.ts";
import { makeOmpFrameAssembler, makeOmpRpcConnection, resolveOmpModelSlug } from "./rpc.ts";

describe("OMP RPC transport and framing", () => {
  it("resolves multi-slash model slugs against reported catalog entries", () => {
    const reported = [
      { provider: "stencil", id: "anthropic/claude-fable-5-2" },
      { provider: "custom/gw", id: "model-v1" },
    ];
    assert.deepEqual(resolveOmpModelSlug("stencil/anthropic/claude-fable-5-2", reported), {
      provider: "stencil",
      modelId: "anthropic/claude-fable-5-2",
    });
    assert.deepEqual(resolveOmpModelSlug("custom/gw/model-v1", reported), {
      provider: "custom/gw",
      modelId: "model-v1",
    });
    assert.isNull(resolveOmpModelSlug("noslash", reported));
  });

  it("reassembles protocol-v2 rpc_chunk frames and rejects corrupted sequences", () => {
    const assembler = makeOmpFrameAssembler(64 * 1024 * 1024);
    const payload = {
      type: "response",
      id: "req-1",
      command: "get_available_models",
      success: true,
      data: {
        models: Array.from({ length: 600 }, (_, i) => ({ provider: "stencil", id: `m-${i}` })),
      },
    };
    const encoded = Buffer.from(JSON.stringify(payload), "utf8");
    const mid = Math.floor(encoded.byteLength / 2);
    const first = assembler.push({
      type: "rpc_chunk",
      chunkId: "c1",
      index: 0,
      count: 2,
      byteLength: encoded.byteLength,
      data: encoded.subarray(0, mid).toString("base64"),
    });
    assert.equal(first.kind, "pending");

    const second = assembler.push({
      type: "rpc_chunk",
      chunkId: "c1",
      index: 1,
      count: 2,
      byteLength: encoded.byteLength,
      data: encoded.subarray(mid).toString("base64"),
    });
    assert.equal(second.kind, "record");
    if (second.kind === "record") {
      assert.deepEqual(second.record, payload);
    }

    // Out-of-order start index fails cleanly.
    const bad = assembler.push({
      type: "rpc_chunk",
      chunkId: "c2",
      index: 1,
      count: 2,
      byteLength: 10,
      data: Buffer.from("0123456789").toString("base64"),
    });
    assert.equal(bad.kind, "error");
  });

  it.effect(
    "captures ready frame, startup available_commands_update, large catalog, and session_settled",
    () =>
      Effect.gen(function* () {
        const stdoutQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const largeModels = Array.from({ length: 550 }, (_, index) => ({
          provider: "stencil",
          id: `org/model-${index}`,
          name: `Model ${index}`,
          contextWindow: 200_000,
          thinking: { efforts: ["low", "high"] },
        }));

        const pushLine = (record: Record<string, unknown>) =>
          Queue.offer(stdoutQueue, new TextEncoder().encode(`${JSON.stringify(record)}\n`)).pipe(
            Effect.asVoid,
          );

        const spawner = ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            yield* pushLine({
              type: "ready",
              protocolVersion: 1,
              supportedProtocolVersions: [1, 2],
              maxFrameBytes: 1_048_576,
              maxReassembledFrameBytes: 67_108_864,
              supportsBashExcludeFromContext: true,
            });
            yield* pushLine({
              type: "available_commands_update",
              commands: [{ name: "security", description: "Scan", source: "builtin" }],
            });
            const stdinSink = Sink.forEach((bytes: Uint8Array) => {
              const lines = new TextDecoder().decode(bytes).split("\n").filter(Boolean);
              return Effect.forEach(
                lines,
                (line) => {
                  const parsed = JSON.parse(line) as Record<string, unknown>;
                  if (parsed["type"] === "get_available_models") {
                    return pushLine({
                      id: parsed["id"],
                      type: "response",
                      command: "get_available_models",
                      success: true,
                      data: { models: largeModels },
                    });
                  }
                  if (parsed["type"] === "prompt") {
                    return pushLine({
                      id: parsed["id"],
                      type: "response",
                      command: "prompt",
                      success: true,
                    }).pipe(Effect.andThen(pushLine({ type: "session_settled" })));
                  }
                  return Effect.void;
                },
                { discard: true },
              );
            });
            return makeFakeChildHandle({
              pid: ChildProcessSpawner.ProcessId(99),
              stdin: stdinSink as never,
              stdout: Stream.fromQueue(stdoutQueue),
              kill: () => Queue.end(stdoutQueue).pipe(Effect.asVoid),
              getInputFd: () => stdinSink as never,
            });
          }),
        );

        const connection = yield* makeOmpRpcConnection({
          command: "omp",
          args: ["--mode", "rpc-ui", "--no-title"],
          cwd: undefined,
          env: {},
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const ready = yield* connection.awaitReady(2_000);
        assert.deepEqual(ready?.supportedProtocolVersions, [1, 2]);
        assert.equal(ready?.maxReassembledFrameBytes, 67_108_864);

        const catalog = yield* connection.request({ type: "get_available_models" }, 5_000);
        assert.lengthOf((catalog as { models: unknown[] }).models, 550);

        const commands = yield* connection.latestCommands;
        assert.lengthOf(commands ?? [], 1);

        yield* connection.request({ type: "prompt", message: "hi" }, 5_000);
        let sawSettled = false;
        for (let i = 0; i < 4; i += 1) {
          const evt = yield* Queue.take(connection.events);
          if (evt["type"] === "session_settled") {
            sawSettled = true;
            break;
          }
        }
        assert.isTrue(sawSettled);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
