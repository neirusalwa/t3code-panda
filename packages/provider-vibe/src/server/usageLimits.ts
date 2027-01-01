import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import { clampPercent, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const OptionalNullOrString = Schema.optional(Schema.NullOr(Schema.String));
const OptionalNullOrNumber = Schema.optional(Schema.NullOr(Schema.Number));
const OptionalNullOrBoolean = Schema.optional(Schema.NullOr(Schema.Boolean));

/**
 * Vibe's Pydantic `ProtocolModel` serializes camelCase aliases (`usagePercentage`,
 * `resetAt`, `paygEnabled`, `resetsAt`), while older/direct payloads can carry
 * snake_case keys. Accept both at the boundary.
 */
const RawVibeBudgetWindow = Schema.Struct({
  name: Schema.String,
  usage_percentage: OptionalNullOrNumber,
  usagePercentage: OptionalNullOrNumber,
  resets_at: OptionalNullOrString,
  resetsAt: OptionalNullOrString,
});

const RawVibeBudget = Schema.Struct({
  usage_percentage: OptionalNullOrNumber,
  usagePercentage: OptionalNullOrNumber,
  reset_at: OptionalNullOrString,
  resetAt: OptionalNullOrString,
  payg_enabled: OptionalNullOrBoolean,
  paygEnabled: OptionalNullOrBoolean,
  windows: Schema.optional(Schema.NullOr(Schema.Array(RawVibeBudgetWindow))),
});

const RawVibePlan = Schema.Struct({
  kind: OptionalNullOrString,
  name: OptionalNullOrString,
  title: OptionalNullOrString,
});

const RawVibeAccountView = Schema.Struct({
  status: OptionalNullOrString,
  plan: Schema.optional(Schema.NullOr(RawVibePlan)),
  budget: Schema.optional(Schema.NullOr(RawVibeBudget)),
});

const decodeRawVibeAccountView = Schema.decodeUnknownOption(RawVibeAccountView);

export interface VibeAccountBudgetWindow {
  readonly name: string;
  readonly usagePercentage: number;
  readonly resetsAt?: string;
}

export interface VibeAccountBudget {
  readonly usagePercentage: number;
  readonly resetAt?: string;
  readonly paygEnabled: boolean;
  readonly windows: ReadonlyArray<VibeAccountBudgetWindow>;
}

export interface VibeAccountPlan {
  readonly kind?: string;
  readonly name?: string;
  readonly title?: string;
}

export interface VibeAccountView {
  readonly status?: string;
  readonly plan?: VibeAccountPlan;
  readonly budget?: VibeAccountBudget;
}

function finiteNumber(
  first: number | null | undefined,
  second: number | null | undefined,
): number | undefined {
  if (typeof first === "number" && Number.isFinite(first)) return first;
  if (typeof second === "number" && Number.isFinite(second)) return second;
  return undefined;
}

function nonEmptyString(
  first: string | null | undefined,
  second?: string | null | undefined,
): string | undefined {
  const value = first ?? second;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseIsoDateTime(value: string | undefined): DateTime.Utc | undefined {
  if (value === undefined) return undefined;
  return Option.getOrUndefined(DateTime.make(value));
}

export function parseVibeAccountView(raw: unknown): VibeAccountView | undefined {
  const decoded = decodeRawVibeAccountView(raw);
  if (Option.isNone(decoded)) return undefined;
  const value = decoded.value;
  const status = nonEmptyString(value.status);
  const plan =
    value.plan == null
      ? undefined
      : (() => {
          const kind = nonEmptyString(value.plan.kind);
          const name = nonEmptyString(value.plan.name);
          const title = nonEmptyString(value.plan.title);
          return {
            ...(kind === undefined ? {} : { kind }),
            ...(name === undefined ? {} : { name }),
            ...(title === undefined ? {} : { title }),
          };
        })();
  const budget = parseRawBudget(value.budget);
  return {
    ...(status === undefined ? {} : { status }),
    ...(plan === undefined ? {} : { plan }),
    ...(budget === undefined ? {} : { budget }),
  };
}

function parseRawBudget(
  raw: typeof RawVibeBudget.Type | null | undefined,
): VibeAccountBudget | undefined {
  if (raw == null) return undefined;
  const usagePercentage = finiteNumber(raw.usage_percentage, raw.usagePercentage);
  if (usagePercentage === undefined) return undefined;
  const resetAt = nonEmptyString(raw.reset_at, raw.resetAt);
  const paygEnabled = raw.payg_enabled ?? raw.paygEnabled ?? false;
  const windows: Array<VibeAccountBudgetWindow> = [];
  for (const entry of raw.windows ?? []) {
    const name = entry.name.trim();
    const percent = finiteNumber(entry.usage_percentage, entry.usagePercentage);
    if (name.length === 0 || percent === undefined) continue;
    const resetsAt = nonEmptyString(entry.resets_at, entry.resetsAt);
    windows.push({
      name,
      usagePercentage: percent,
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
  }
  return {
    usagePercentage,
    ...(resetAt === undefined ? {} : { resetAt }),
    paygEnabled,
    windows,
  };
}

export function parseVibeAccountBudget(raw: unknown): VibeAccountBudget | undefined {
  const view = parseVibeAccountView(raw);
  if (view === undefined) return undefined;
  if (view.status !== undefined && view.status !== "ready") return undefined;
  return view.budget;
}

export function vibeAccountPlanLabel(raw: unknown): string | undefined {
  const view = parseVibeAccountView(raw);
  if (view?.plan === undefined) return undefined;
  return view.plan.title ?? view.plan.name;
}

const WEEK_WINDOW_MINS = 7 * 24 * 60;

function formatWindowLabel(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) return "Usage";
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
}

function buildAdditionalWindow(
  window: VibeAccountBudgetWindow,
  paygEnabled: boolean,
): ServerProviderUsageWindow {
  const normalized = window.name.trim().toLowerCase();
  const isWeekly = normalized === "week" || normalized === "weekly";
  const end = parseIsoDateTime(window.resetsAt);
  return {
    id: isWeekly ? "weekly" : normalized,
    kind: isWeekly ? "weekly" : "other",
    label: isWeekly ? "Weekly" : formatWindowLabel(window.name),
    usedPercent: clampPercent(window.usagePercentage),
    ...(end === undefined ? {} : { resetsAt: DateTime.formatIso(end) }),
    ...(isWeekly ? { windowDurationMins: WEEK_WINDOW_MINS } : {}),
    ...(paygEnabled ? { overageAllowed: true } : {}),
  };
}

/** Projects Vibe's `_account/read` `AccountView` into T3's usage-limits windows. */
export function vibeUsageLimits(
  account: unknown,
  checkedAt: string,
): ServerProviderUsageLimits | undefined {
  const budget = parseVibeAccountBudget(account);
  if (budget === undefined) return undefined;
  const monthlyEnd = parseIsoDateTime(budget.resetAt);
  const windows: Array<ServerProviderUsageWindow> = [
    {
      id: "monthly",
      kind: "monthly",
      label: "Monthly",
      usedPercent: clampPercent(budget.usagePercentage),
      ...(monthlyEnd === undefined
        ? {}
        : {
            resetsAt: DateTime.formatIso(monthlyEnd),
            windowDurationMins: Duration.toMinutes(
              DateTime.distance(DateTime.subtract(monthlyEnd, { months: 1 }), monthlyEnd),
            ),
          }),
      ...(budget.paygEnabled ? { overageAllowed: true } : {}),
    },
  ];
  const seenIds = new Set<string>(["monthly"]);
  for (const extra of budget.windows) {
    const projected = buildAdditionalWindow(extra, budget.paygEnabled);
    if (seenIds.has(projected.id)) continue;
    seenIds.add(projected.id);
    windows.push(projected);
  }
  return makeUsageLimits({ checkedAt, windows });
}
