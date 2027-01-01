import { assert, describe, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { VibeSettings } from "../settings.ts";
import { parseVibeSessionMeta, VIBE_USAGE_PROVIDER, vibeUsageReader } from "./usage.ts";

const fsLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const defaultServerSettings = Schema.decodeSync(ServerSettings)({});
const defaultVibeSettings = Schema.decodeSync(VibeSettings)({ enabled: true });

describe("vibeUsageReader", () => {
  it("parses Vibe 3.x token_usage and legacy 2.x stats from meta.json", () => {
    const v3 = parseVibeSessionMeta({
      session_id: "sess-v3-1",
      start_time: "2027-01-01T10:00:00Z",
      end_time: "2027-01-01T10:05:00Z",
      config: { active_model: "mistral-large-4-0", model_name: "mistral-large-4-0" },
      token_usage: {
        input_tokens: 1500,
        cached_input_tokens: 400,
        output_tokens: 250,
        total_tokens: 1750,
      },
    });
    assert.strictEqual(v3.length, 1);
    assert.deepEqual(v3[0], {
      provider: VIBE_USAGE_PROVIDER,
      timestampMs: Date.parse("2027-01-01T10:05:00Z"),
      model: "mistral-large-4-0",
      sessionId: "sess-v3-1",
      totals: {
        uncachedInputTokens: 1100,
        cachedInputTokens: 400,
        cacheCreationTokens: 0,
        outputTokens: 250,
        reasoningTokens: 0,
      },
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: JSON.stringify(["vibe", "sess-v3-1"]),
    });

    const v2 = parseVibeSessionMeta({
      session_id: "sess-v2-1",
      start_time: "2027-01-01T09:00:00Z",
      config: { active_model: "devstral-2" },
      stats: {
        session_prompt_tokens: 600,
        session_cached_tokens: 800,
        session_completion_tokens: 120,
        session_cost: 0.042,
      },
    });
    assert.strictEqual(v2.length, 1);
    assert.deepEqual(v2[0]?.totals, {
      uncachedInputTokens: 0,
      cachedInputTokens: 600,
      cacheCreationTokens: 0,
      outputTokens: 120,
      reasoningTokens: 0,
    });
    assert.strictEqual(v2[0]?.reportedCostUsd, 0.042);

    assert.deepEqual(
      parseVibeSessionMeta({
        session_id: "sess-empty",
        start_time: "2027-01-01T09:00:00Z",
        token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      }),
      [],
    );
  });

  it.live(
    "scans VIBE_HOME/logs/session meta.json files, skips plugins, and filters by window",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vibe-usage-" });
        const sessionsRoot = path.join(root, "logs", "session");
        const activeDir = path.join(sessionsRoot, "session_20270101_abcd1234");
        const oldDir = path.join(sessionsRoot, "session_20250101_old00001");
        const pluginsDir = path.join(sessionsRoot, "plugins", "demo");

        yield* fs.makeDirectory(activeDir, { recursive: true });
        yield* fs.makeDirectory(oldDir, { recursive: true });
        yield* fs.makeDirectory(pluginsDir, { recursive: true });

        yield* fs.writeFileString(
          path.join(activeDir, "meta.json"),
          JSON.stringify({
            session_id: "sess-recent",
            start_time: "2027-01-01T11:00:00Z",
            end_time: "2027-01-01T11:10:00Z",
            config: { model_name: "mistral-large-4-0" },
            token_usage: {
              input_tokens: 500,
              cached_input_tokens: 100,
              output_tokens: 80,
              total_tokens: 580,
            },
          }),
        );
        yield* fs.writeFileString(
          path.join(oldDir, "meta.json"),
          JSON.stringify({
            session_id: "sess-old",
            start_time: "2025-01-01T11:00:00Z",
            config: { model_name: "devstral-1" },
            token_usage: { input_tokens: 500, output_tokens: 80, total_tokens: 580 },
          }),
        );
        yield* fs.writeFileString(
          path.join(pluginsDir, "meta.json"),
          JSON.stringify({
            session_id: "sess-plugin-should-skip",
            start_time: "2027-01-01T11:00:00Z",
            token_usage: { input_tokens: 999, output_tokens: 999, total_tokens: 1998 },
          }),
        );

        assert.strictEqual(vibeUsageReader.kind, "scan");
        if (vibeUsageReader.kind !== "scan") return;
        const scans = yield* vibeUsageReader.scan({
          instances: [
            {
              instanceId: ProviderInstanceId.make("vibe-test"),
              config: defaultVibeSettings,
              environment: { VIBE_HOME: root },
              configured: true,
            },
          ],
          settings: defaultServerSettings,
          windowStartMs: Date.parse("2026-12-01T00:00:00Z"),
          retentionCutoffMs: Date.parse("2026-01-01T00:00:00Z"),
          awaitRefresh: true,
        });

        assert.strictEqual(scans.length, 1);
        assert.strictEqual(scans[0]?.status, "ok");
        assert.strictEqual(scans[0]?.files?.length, 1);
        assert.strictEqual(scans[0]?.files?.[0]?.records[0]?.sessionId, "sess-recent");

        const missingScans = yield* vibeUsageReader.scan({
          instances: [
            {
              instanceId: ProviderInstanceId.make("vibe-missing"),
              config: defaultVibeSettings,
              environment: { VIBE_HOME: path.join(root, "does-not-exist") },
              configured: true,
            },
          ],
          settings: defaultServerSettings,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: true,
        });
        assert.strictEqual(missingScans[0]?.status, "missing");
        assert.isNull(missingScans[0]?.files);
      }).pipe(Effect.scoped, Effect.provide(fsLayer)),
  );
});
