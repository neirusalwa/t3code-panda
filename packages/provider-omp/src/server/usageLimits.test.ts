import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeFakeChildHandle } from "./fakeOmp.testkit.ts";
import { parseOmpUsageJson, probeOmpUsageLimits } from "./usageLimits.ts";

const STENCIL_USAGE_FIXTURE = {
  generatedAt: 1798843198886,
  reports: [
    {
      provider: "stencil",
      fetchedAt: 1798843198873,
      limits: [
        {
          id: "stencil:5h",
          label: "omp pass",
          scope: { provider: "stencil", windowId: "5h", shared: true },
          window: { id: "5h", label: "5 Hour", durationMs: 18000000 },
          amount: {
            used: 0,
            limit: 100,
            remaining: 100,
            usedFraction: 0,
            remainingFraction: 1,
            unit: "percent",
          },
          status: "ok",
        },
        {
          id: "stencil:7d",
          label: "omp pass",
          scope: { provider: "stencil", windowId: "7d", shared: true },
          window: {
            id: "7d",
            label: "Weekly",
            durationMs: 604800000,
            resetsAt: 1799222050000,
          },
          amount: {
            used: 34.089999999999996,
            limit: 100,
            remaining: 65.91,
            usedFraction: 0.3409,
            remainingFraction: 0.6591,
            unit: "percent",
          },
          status: "ok",
        },
        {
          id: "stencil:30d",
          label: "omp pass media",
          scope: { provider: "stencil", windowId: "30d", tier: "media" },
          window: { id: "30d", label: "30 Day", durationMs: 2592000000 },
          amount: {
            used: 0,
            limit: 100,
            remaining: 100,
            usedFraction: 0,
            remainingFraction: 1,
            unit: "percent",
          },
          status: "ok",
        },
      ],
      resetCredits: { availableCount: 0, redeemableCount: 0, credits: [] },
      metadata: {
        workspaceId: "wrk_fpfxlxw2yri3l5bn",
        subscriptionPlan: "Core",
        planStatus: "active",
        email: "user@example.com",
      },
    },
  ],
};

describe("parseOmpUsageJson", () => {
  it("maps Stencil 5h, 7d, and 30d windows with rounded percent, reset time, and auth metadata", () => {
    const parsed = parseOmpUsageJson(
      JSON.stringify(STENCIL_USAGE_FIXTURE),
      "2027-01-01T00:00:00.000Z",
    );
    assert.isDefined(parsed);
    if (!parsed) return;

    assert.equal(
      parsed.usageLimits.checkedAt,
      DateTime.formatIso(DateTime.makeUnsafe(1798843198886)),
    );
    assert.deepEqual(parsed.auth, {
      email: "user@example.com",
      workspaceId: "wrk_fpfxlxw2yri3l5bn",
      label: "Core",
    });
    assert.lengthOf(parsed.usageLimits.windows, 3);

    const [session, weekly, monthly] = parsed.usageLimits.windows;
    assert.deepInclude(session, {
      id: "stencil:wrk_fpfxlxw2yri3l5bn/user@example.com:5h",
      kind: "session",
      usedPercent: 0,
      windowDurationMins: 300,
      providerIds: ["stencil"],
    });
    assert.include(session!.label, "5 Hour");

    assert.deepInclude(weekly, {
      id: "stencil:wrk_fpfxlxw2yri3l5bn/user@example.com:7d",
      kind: "weekly",
      usedPercent: 34.09,
      windowDurationMins: 10080,
      resetsAt: DateTime.formatIso(DateTime.makeUnsafe(1799222050000)),
      providerIds: ["stencil"],
    });

    assert.deepInclude(monthly, {
      id: "stencil:wrk_fpfxlxw2yri3l5bn/user@example.com:30d",
      kind: "monthly",
      usedPercent: 0,
      windowDurationMins: 43200,
      providerIds: ["stencil"],
    });
    assert.include(monthly!.label, "media");
  });

  it("scopes window IDs by provider and account identity so shared bare limit IDs never collide", () => {
    const parsed = parseOmpUsageJson(
      {
        generatedAt: 1798843200000,
        reports: [
          {
            provider: "openai",
            metadata: { workspaceId: "wrk_openai_1", email: "dev@example.com" },
            limits: [
              {
                id: "5h",
                label: "5 Hour",
                window: { id: "5h", label: "5 Hour", durationMs: 18000000 },
                amount: { usedFraction: 0.25 },
              },
            ],
          },
          {
            provider: "anthropic",
            metadata: { workspaceId: "wrk_anthropic_1", email: "dev@example.com" },
            limits: [
              {
                id: "5h",
                label: "5 Hour",
                window: { id: "5h", label: "5 Hour", durationMs: 18000000 },
                amount: { usedFraction: 0.6 },
              },
            ],
          },
          {
            provider: "openai",
            metadata: { workspaceId: "wrk_openai_2", email: "other@example.com" },
            limits: [
              {
                id: "5h",
                label: "5 Hour",
                window: { id: "5h", label: "5 Hour", durationMs: 18000000 },
                amount: { usedFraction: 0.8 },
              },
            ],
          },
        ],
      },
      "2027-01-01T00:00:00.000Z",
    );
    assert.isDefined(parsed);
    if (!parsed) return;

    assert.lengthOf(parsed.usageLimits.windows, 3);
    const byId = new Map(parsed.usageLimits.windows.map((w) => [w.id, w]));
    assert.equal(byId.get("openai:wrk_openai_1/dev@example.com:5h")?.usedPercent, 25);
    assert.equal(byId.get("anthropic:wrk_anthropic_1/dev@example.com:5h")?.usedPercent, 60);
    assert.equal(byId.get("openai:wrk_openai_2/other@example.com:5h")?.usedPercent, 80);
  });

  it("supports multiple subscription providers, percent/ratio fallbacks, and reset credits", () => {
    const parsed = parseOmpUsageJson(
      {
        generatedAt: 1798843200000,
        reports: [
          {
            provider: "stencil",
            limits: [
              {
                id: "stencil:5h",
                label: "omp pass",
                scope: { provider: "stencil", windowId: "5h" },
                window: { id: "5h", label: "5 Hour", durationMs: 18000000 },
                amount: { usedFraction: 0.42 },
              },
            ],
            resetCredits: { availableCount: 2 },
          },
          {
            provider: "anthropic",
            limits: [
              {
                id: "anthropic:custom",
                label: "Burst",
                scope: { provider: "anthropic", windowId: "1d", tier: "opus" },
                window: { id: "1d", label: "Daily", durationMs: 86400000 },
                amount: { used: 75, limit: 100, unit: "requests" },
              },
            ],
          },
        ],
      },
      "2027-01-01T00:00:00.000Z",
    );
    assert.isDefined(parsed);
    if (!parsed) return;

    assert.equal(parsed.usageLimits.resetCredits?.availableCount, 2);
    assert.isUndefined(parsed.auth);
    const byId = new Map(parsed.usageLimits.windows.map((w) => [w.id, w]));
    assert.include(byId.get("stencil:5h")!.label, "stencil");
    assert.equal(byId.get("stencil:5h")!.usedPercent, 42);
    assert.equal(byId.get("anthropic:custom")!.kind, "other");
    assert.equal(byId.get("anthropic:custom")!.usedPercent, 75);
    assert.include(byId.get("anthropic:custom")!.label, "anthropic");
    assert.include(byId.get("anthropic:custom")!.label, "opus");
  });

  it("returns undefined for malformed or empty payloads", () => {
    assert.isUndefined(parseOmpUsageJson("not-json", "2027-01-01T00:00:00.000Z"));
    assert.isUndefined(parseOmpUsageJson({ reports: [] }, "2027-01-01T00:00:00.000Z"));
  });
});

describe("probeOmpUsageLimits", () => {
  it.effect("runs omp with --profile and usage --json passively", () =>
    Effect.gen(function* () {
      const seenCommands: Array<{ command: string; args: ReadonlyArray<string> }> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag === "StandardCommand") {
          seenCommands.push({ command: command.command, args: command.args.map(String) });
        }
        return Effect.succeed(
          makeFakeChildHandle({
            pid: ChildProcessSpawner.ProcessId(42),
            stdout: Stream.make(new TextEncoder().encode(JSON.stringify(STENCIL_USAGE_FIXTURE))),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
          }),
        );
      });

      const result = yield* probeOmpUsageLimits({ binaryPath: "omp", profile: "work" }, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      assert.lengthOf(seenCommands, 1);
      assert.include(seenCommands[0]!.args, "--profile=work");
      assert.include(seenCommands[0]!.args, "usage");
      assert.include(seenCommands[0]!.args, "--json");
      assert.isDefined(result?.usageLimits);
      assert.lengthOf(result!.usageLimits.windows, 3);
    }),
  );

  it.effect("reports probeFailed on non-zero exit without throwing", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          makeFakeChildHandle({
            pid: ChildProcessSpawner.ProcessId(43),
            stderr: Stream.make(new TextEncoder().encode("error")),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            isRunning: Effect.succeed(false),
          }),
        ),
      );

      const result = yield* probeOmpUsageLimits({ binaryPath: "omp", profile: "" }, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(result?.usageLimits.unavailable?.reason, "probeFailed");
    }),
  );

  it.effect("clears inherited OMP_PROFILE and PI_PROFILE when profile is explicitly default", () =>
    Effect.gen(function* () {
      let spawnedEnv: Record<string, unknown> | undefined;
      let spawnedArgs: ReadonlyArray<string> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag === "StandardCommand") {
          spawnedEnv = command.options.env;
          spawnedArgs = command.args.map(String);
        }
        return Effect.succeed(
          makeFakeChildHandle({
            pid: ChildProcessSpawner.ProcessId(44),
            stdout: Stream.make(new TextEncoder().encode(JSON.stringify(STENCIL_USAGE_FIXTURE))),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
          }),
        );
      });

      yield* probeOmpUsageLimits(
        { binaryPath: "omp", profile: "default" },
        { OMP_PROFILE: "work", PI_PROFILE: "legacy", PATH: "/usr/bin" },
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      assert.notInclude(spawnedArgs, "--profile=work");
      assert.isUndefined(spawnedEnv?.["OMP_PROFILE"]);
      assert.isUndefined(spawnedEnv?.["PI_PROFILE"]);
      assert.equal(spawnedEnv?.["PATH"], "/usr/bin");
    }),
  );
});
