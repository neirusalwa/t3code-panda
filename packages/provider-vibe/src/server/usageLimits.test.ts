import { assert, describe, it } from "@effect/vitest";

import { parseVibeAccountBudget, vibeAccountPlanLabel, vibeUsageLimits } from "./usageLimits.ts";

describe("vibeUsageLimits", () => {
  const checkedAt = "2027-01-01T12:00:00.000Z";

  it("maps monthly and weekly budget windows with payg_enabled -> overageAllowed", () => {
    const limits = vibeUsageLimits(
      {
        status: "ready",
        plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" },
        budget: {
          usage_percentage: 42.5,
          reset_at: "2027-02-01T00:00:00Z",
          payg_enabled: true,
          windows: [
            {
              name: "week",
              usage_percentage: 18,
              resets_at: "2027-01-08T00:00:00Z",
            },
          ],
        },
      },
      checkedAt,
    );

    assert.isDefined(limits);
    assert.strictEqual(limits.checkedAt, checkedAt);
    assert.deepEqual(limits.windows, [
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 18,
        resetsAt: "2027-01-08T00:00:00.000Z",
        windowDurationMins: 10_080,
        overageAllowed: true,
      },
      {
        id: "monthly",
        kind: "monthly",
        label: "Monthly",
        usedPercent: 42.5,
        resetsAt: "2027-02-01T00:00:00.000Z",
        windowDurationMins: 44_640,
        overageAllowed: true,
      },
    ]);
  });

  it("accepts camelCase Pydantic ProtocolModel serialization and clamps out-of-range percents", () => {
    const limits = vibeUsageLimits(
      {
        status: "ready",
        budget: {
          usagePercentage: 145,
          resetAt: "2027-02-01T00:00:00+00:00",
          paygEnabled: false,
          windows: [{ name: "week", usagePercentage: -12, resetsAt: null }],
        },
      },
      checkedAt,
    );

    assert.isDefined(limits);
    assert.deepEqual(limits.windows, [
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 0,
        windowDurationMins: 10_080,
      },
      {
        id: "monthly",
        kind: "monthly",
        label: "Monthly",
        usedPercent: 100,
        resetsAt: "2027-02-01T00:00:00.000Z",
        windowDurationMins: 44_640,
      },
    ]);
  });

  it("returns undefined when budget is missing or account is not ready", () => {
    assert.isUndefined(parseVibeAccountBudget(null));
    assert.isUndefined(vibeUsageLimits({ status: "ready", budget: null }, checkedAt));
    assert.isUndefined(
      vibeUsageLimits(
        {
          status: "unauthorized",
          budget: { usage_percentage: 50, payg_enabled: false },
        },
        checkedAt,
      ),
    );
  });

  it("prefers plan title and falls back to plan name for auth label", () => {
    assert.strictEqual(
      vibeAccountPlanLabel({ plan: { kind: "chat", name: "MAX", title: "Max" } }),
      "Max",
    );
    assert.strictEqual(vibeAccountPlanLabel({ plan: { kind: "api", name: "API" } }), "API");
    assert.isUndefined(vibeAccountPlanLabel({ status: "ready" }));
  });
});
