import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { OmpSettings } from "../settings.ts";
import { ompUsageFormat, ompUsageReader, resolveOmpSessionsDir } from "./usage.ts";

const decodeOmpSettings = Schema.decodeSync(OmpSettings);

describe("OMP transcript usage reader", () => {
  it("parses OMP assistant message usage with reasoningTokens and model_usage entries", () => {
    const state = ompUsageFormat.state!.initial();
    assert.deepEqual(
      ompUsageFormat.parseLine(
        JSON.stringify({ type: "session", id: "01a2c68f-299f-7024-b890-b3c74fa008c2" }),
        state,
      ),
      [],
    );
    assert.equal(state.sessionId, "01a2c68f-299f-7024-b890-b3c74fa008c2");

    const records = ompUsageFormat.parseLine(
      JSON.stringify({
        type: "message",
        id: "9351789e",
        timestamp: "2026-12-30T10:49:57.931Z",
        message: {
          role: "assistant",
          provider: "stencil",
          model: "deepseek/deepseek-v4.1-flash",
          usage: {
            input: 240,
            output: 381,
            cacheRead: 27136,
            cacheWrite: 0,
            reasoningTokens: 287,
            cost: { total: 0.000346 },
          },
        },
      }),
      state,
    );
    assert.lengthOf(records, 1);
    assert.equal(String(records[0]!.provider), "omp");
    assert.deepInclude(records[0], {
      model: "stencil/deepseek/deepseek-v4.1-flash",
      rateModel: "deepseek/deepseek-v4.1-flash",
      sessionId: "01a2c68f-299f-7024-b890-b3c74fa008c2",
      reportedCostUsd: 0.000346,
    });
    assert.deepEqual(records[0]!.totals, {
      uncachedInputTokens: 240,
      cachedInputTokens: 27136,
      cacheCreationTokens: 0,
      outputTokens: 381,
      reasoningTokens: 287,
    });

    const modelUsage = ompUsageFormat.parseLine(
      JSON.stringify({
        type: "model_usage",
        id: "mu-1",
        timestamp: "2026-12-30T10:50:00.000Z",
        provider: "stencil",
        model: "anthropic/claude-fable-5-2",
        usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 5 },
      }),
      state,
    );
    assert.lengthOf(modelUsage, 1);
    assert.equal(modelUsage[0]!.model, "stencil/anthropic/claude-fable-5-2");

    // Faux provider usage is skipped.
    assert.deepEqual(
      ompUsageFormat.parseLine(
        JSON.stringify({
          type: "model_usage",
          id: "mu-faux",
          timestamp: "2026-12-30T10:50:01.000Z",
          provider: "faux",
          model: "demo",
          usage: { input: 10, output: 10 },
        }),
        state,
      ),
      [],
    );
  });

  it.effect("isolates session directories by profile while honoring default overrides", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "omp-usage-home-" });

      // Named profiles ignore PI_CODING_AGENT_DIR and resolve under ~/.omp/profiles/<name>/agent/sessions.
      const profileDir = yield* resolveOmpSessionsDir(
        { PI_CODING_AGENT_DIR: path.join(home, "custom-agent") },
        home,
        "work",
      );
      assert.equal(profileDir, path.join(home, ".omp", "profiles", "work", "agent", "sessions"));

      // Default profile respects PI_CODING_AGENT_DIR.
      const defaultDir = yield* resolveOmpSessionsDir(
        { PI_CODING_AGENT_DIR: path.join(home, "custom-agent") },
        home,
      );
      assert.equal(defaultDir, path.join(home, "custom-agent", "sessions"));

      assert.equal(ompUsageReader.kind, "transcripts");
      if (ompUsageReader.kind === "transcripts") {
        assert.equal(
          ompUsageReader.sessionIdOf?.(
            "/home/u/.omp/agent/sessions/-repo/2026-12-30T10-46-40-799Z_01a2c68f.jsonl",
          ),
          "01a2c68f",
        );

        const defaultDirs = yield* ompUsageReader
          .directories(
            {
              instanceId: ProviderInstanceId.make("omp"),
              configured: true,
              config: decodeOmpSettings({ enabled: true, profile: "default" }),
              environment: { OMP_PROFILE: "personal", PI_PROFILE: "legacy" },
            },
            { awaitRefresh: false },
          )
          .pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.Platform, "linux"),
          );
        assert.deepEqual(defaultDirs, [{ dir: path.join(home, ".omp", "agent", "sessions") }]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
