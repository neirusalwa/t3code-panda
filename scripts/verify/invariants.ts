// oxlint-disable effecttsgo/global-date -- standalone verify harness
import type { Page } from "playwright-core";
import type { VerifySession } from "./types.ts";
import { sleep } from "./capture.ts";

const IGNORED_CONSOLE = [
  /Download the React DevTools/i,
  /Electron Security Warning/i,
  /Autofill\.enable/i,
  /Cursor Browser Automation/i,
];

export const seriousConsoleErrors = (session: VerifySession) => [
  ...session.pageErrors.map((text) => ({ type: "pageerror", text })),
  ...session.consoleEntries
    .filter((e) => e.type === "error")
    .filter((e) => !IGNORED_CONSOLE.some((re) => re.test(e.text)))
    .map((e) => ({ type: e.type, text: e.text })),
];

export const assertNoSeriousErrors = (session: VerifySession) => {
  const bad = seriousConsoleErrors(session);
  if (bad.length) {
    throw new Error(
      `Uncaught/console errors:\n${bad
        .slice(0, 8)
        .map((e) => `- [${e.type}] ${e.text}`)
        .join("\n")}`,
    );
  }
};

export const assertNotBlankScreen = async (page: Page) => {
  const state = await page.evaluate(() => {
    const body = document.body;
    if (!body) return { ok: false, reason: "no body" };
    const text = (body.innerText || "").replace(/\s+/g, " ").trim();
    const children = body.children.length;
    const root = document.querySelector(
      "#root, #app, [data-sidebar], [data-testid='composer-editor']",
    );
    return {
      ok: children > 0 && (text.length > 0 || root !== null),
      reason: `children=${children} textLen=${text.length} hasRoot=${Boolean(root)}`,
    };
  });
  if (!state.ok) throw new Error(`Blank screen detected (${state.reason}).`);
};

export const assertNoStuckSpinner = async (page: Page, timeoutMs = 15_000) => {
  const spinner = page.locator('[aria-busy="true"], [data-loading="true"], .animate-spin:visible');
  const count = await spinner.count().catch(() => 0);
  if (count === 0) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const visible = await spinner
      .first()
      .isVisible()
      .catch(() => false);
    if (!visible) return;
    await sleep(250);
  }
  throw new Error(`Spinner/loading indicator stayed visible longer than ${timeoutMs}ms.`);
};

export const checkCoreInvariants = async (session: VerifySession) => {
  assertNoSeriousErrors(session);
  await assertNotBlankScreen(session.page);
  await assertNoStuckSpinner(session.page);
};
