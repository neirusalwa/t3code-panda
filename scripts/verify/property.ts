import * as fc from "fast-check";
import type { VerifySession } from "./types.ts";
import { sleep, screenshot } from "./capture.ts";
import { checkCoreInvariants } from "./invariants.ts";
import { SEEDED_THREAD_TITLE, STEP_TIMEOUT_MS } from "./types.ts";

export type PropertyAction =
  | "toggle-sidebar"
  | "open-close-palette"
  | "open-close-settings"
  | "toggle-terminal"
  | "toggle-diff"
  | "switch-seeded-thread"
  | "type-composer"
  | "resize-window"
  | "reload";

const ACTIONS: PropertyAction[] = [
  "toggle-sidebar",
  "open-close-palette",
  "open-close-settings",
  "toggle-terminal",
  "toggle-diff",
  "switch-seeded-thread",
  "type-composer",
  "resize-window",
  "reload",
];

const perform = async (session: VerifySession, action: PropertyAction) => {
  const page = session.page;
  switch (action) {
    case "toggle-sidebar":
      await page.keyboard.press("Control+B");
      await sleep(250);
      await page.keyboard.press("Control+B");
      await sleep(250);
      break;
    case "open-close-palette":
      await page.keyboard.press("Control+K");
      await sleep(300);
      await page.keyboard.press("Escape");
      await sleep(200);
      break;
    case "open-close-settings": {
      const btn = page.getByRole("button", { name: /^Settings$/ });
      if ((await btn.count()) > 0) {
        await btn.first().click();
        await sleep(400);
        await page.keyboard.press("Escape");
        const back = page.getByRole("button", { name: /^Back$/ });
        if (await back.isVisible().catch(() => false)) await back.click();
        await sleep(200);
      }
      break;
    }
    case "toggle-terminal":
      await page.keyboard.press("Control+J");
      await sleep(400);
      await page.keyboard.press("Control+J");
      await sleep(200);
      break;
    case "toggle-diff":
      await page.keyboard.press("Control+D");
      await sleep(400);
      await page.keyboard.press("Control+D");
      await sleep(200);
      break;
    case "switch-seeded-thread": {
      const thread = page.locator("li[data-thread-item]", { hasText: SEEDED_THREAD_TITLE });
      if (await thread.isVisible().catch(() => false)) await thread.click();
      await sleep(300);
      break;
    }
    case "type-composer": {
      const editor = page.locator('[data-testid="composer-editor"]');
      if (await editor.isVisible().catch(() => false)) {
        await editor.click();
        await page.keyboard.type("p", { delay: 10 });
        await page.keyboard.press("Backspace");
      }
      break;
    }
    case "resize-window":
      await page.setViewportSize({ width: 1100, height: 720 });
      await sleep(200);
      await page.setViewportSize({ width: 1280, height: 800 });
      await sleep(200);
      break;
    case "reload":
      await page.reload({ timeout: STEP_TIMEOUT_MS, waitUntil: "domcontentloaded" });
      await page
        .locator("li[data-thread-item]", { hasText: SEEDED_THREAD_TITLE })
        .waitFor({ timeout: STEP_TIMEOUT_MS });
      break;
    default: {
      const _exhaustive: never = action;
      throw new Error(`Unhandled action: ${_exhaustive}`);
    }
  }
};

export type PropertyReport = {
  seed: number;
  sequences: number;
  actionsPerSequence: number;
  ok: boolean;
  failingSequence?: PropertyAction[];
  error?: string;
};

const failureReport = (input: {
  seed: number;
  sequences: number;
  actionsPerSequence: number;
  error: string;
  failingSequence?: PropertyAction[];
}): PropertyReport => {
  const report: PropertyReport = {
    seed: input.seed,
    sequences: input.sequences,
    actionsPerSequence: input.actionsPerSequence,
    ok: false,
    error: input.error,
  };
  if (input.failingSequence?.length) report.failingSequence = input.failingSequence;
  return report;
};

export const runProperty = async (
  session: VerifySession,
  options: { seed: number; sequences?: number; actionsPerSequence?: number },
): Promise<PropertyReport> => {
  const sequences = options.sequences ?? 5;
  const actionsPerSequence = options.actionsPerSequence ?? 6;
  const actionArb = fc.constantFrom(...ACTIONS);
  const seqArb = fc.array(actionArb, {
    minLength: actionsPerSequence,
    maxLength: actionsPerSequence,
  });

  let failingSequence: PropertyAction[] | undefined;
  let error: string | undefined;

  try {
    await fc.assert(
      fc.asyncProperty(seqArb, async (actions) => {
        for (const action of actions) {
          await perform(session, action);
          await checkCoreInvariants(session);
        }
        // State survives: seeded thread still reachable without another reload.
        const thread = session.page.locator("li[data-thread-item]", {
          hasText: SEEDED_THREAD_TITLE,
        });
        const show = session.page.getByRole("button", { name: /Show sidebar/i });
        if (await show.isVisible().catch(() => false)) {
          await session.page.keyboard.press("Control+B");
          await sleep(300);
        }
        await thread.waitFor({ timeout: STEP_TIMEOUT_MS });
      }),
      {
        seed: options.seed,
        numRuns: sequences,
        verbose: true,
        endOnFailure: true,
      },
    );
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    const match = /\[\s*([^\]]+)\s*\]/.exec(error);
    if (match?.[1]) {
      failingSequence = match[1]
        .split(",")
        .map((s) => s.trim().replace(/^"|"$/g, ""))
        .filter((s): s is PropertyAction => (ACTIONS as string[]).includes(s));
    }
    await screenshot(session, "property", "failure");
    return failureReport({
      seed: options.seed,
      sequences,
      actionsPerSequence,
      error,
      ...(failingSequence?.length ? { failingSequence } : {}),
    });
  }

  await screenshot(session, "property", "after");
  return {
    seed: options.seed,
    sequences,
    actionsPerSequence,
    ok: true,
  };
};
