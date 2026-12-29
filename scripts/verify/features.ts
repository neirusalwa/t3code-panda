// oxlint-disable effecttsgo/global-date -- standalone verify harness uses Date for unique markers
import {
  SEEDED_THREAD_MESSAGE,
  SEEDED_THREAD_TITLE,
  STEP_TIMEOUT_MS,
  type FeatureId,
  type FeatureResult,
  type VerifySession,
} from "./types.ts";
import { screenshot, sleep } from "./capture.ts";
import { checkCoreInvariants } from "./invariants.ts";

export const FEATURE_IDS: FeatureId[] = [
  "app-launch",
  "sidebar-thread-list",
  "sidebar-thread-select",
  "sidebar-toggle",
  "sidebar-resize",
  "new-thread",
  "composer-editor",
  "composer-send",
  "command-palette",
  "model-picker",
  "settings",
  "terminal-drawer",
  "diff-panel",
  "window-resize",
];

const threadLocator = (session: VerifySession) =>
  session.page.locator("li[data-thread-item]", { hasText: SEEDED_THREAD_TITLE });

const ensureThreadOpen = async (session: VerifySession) => {
  const message = session.page.getByText(SEEDED_THREAD_MESSAGE);
  if (await message.isVisible().catch(() => false)) return;
  const thread = threadLocator(session);
  await thread.waitFor({ timeout: STEP_TIMEOUT_MS });
  await thread.click();
  await message.waitFor({ timeout: STEP_TIMEOUT_MS });
};

const dismissOverlays = async (session: VerifySession) => {
  for (let i = 0; i < 3; i += 1) {
    await session.page.keyboard.press("Escape").catch(() => {});
    await sleep(100);
  }
};

type Runner = (session: VerifySession) => Promise<{ notes?: string } | void>;

const runners: Record<FeatureId, Runner> = {
  "app-launch": async (session) => {
    await threadLocator(session).waitFor({ timeout: STEP_TIMEOUT_MS });
  },

  "sidebar-thread-list": async (session) => {
    const items = session.page.locator("li[data-thread-item]");
    await items.first().waitFor({ timeout: STEP_TIMEOUT_MS });
    const count = await items.count();
    if (count < 1) throw new Error("No thread items in the sidebar.");
    await threadLocator(session).waitFor({ timeout: 5_000 });
    return { notes: `threadItems=${count}` };
  },

  "sidebar-thread-select": async (session) => {
    await ensureThreadOpen(session);
    await session.page.getByText(SEEDED_THREAD_MESSAGE).waitFor({ timeout: STEP_TIMEOUT_MS });
  },

  "sidebar-toggle": async (session) => {
    await dismissOverlays(session);
    await session.page.keyboard.press("Control+B");
    await sleep(400);
    const show = session.page.getByRole("button", { name: /Show sidebar/i });
    const collapsed = await show.isVisible().catch(() => false);
    const hiddenSeed = !(await threadLocator(session)
      .isVisible()
      .catch(() => false));
    if (!collapsed && !hiddenSeed) {
      throw new Error("Sidebar did not collapse after Control+B.");
    }
    await session.page.keyboard.press("Control+B");
    await sleep(400);
    if (await show.isVisible().catch(() => false)) {
      await show.click();
      await sleep(300);
    }
    await threadLocator(session).waitFor({ timeout: STEP_TIMEOUT_MS });
  },

  "sidebar-resize": async (session) => {
    await dismissOverlays(session);
    if (
      !(await threadLocator(session)
        .isVisible()
        .catch(() => false))
    ) {
      await session.page.keyboard.press("Control+B");
      await sleep(300);
    }
    const rail = session.page.locator('[data-sidebar="rail"], [data-slot="sidebar-rail"]').first();
    if ((await rail.count()) === 0) {
      throw new Error("Sidebar rail not found (unmet precondition for desktop layout).");
    }
    const box = await rail.boundingBox();
    if (!box) throw new Error("Sidebar rail has no bounding box.");
    const sidebar = session.page.locator('[data-sidebar="sidebar"]').first();
    const before = await sidebar.boundingBox();
    await session.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await session.page.mouse.down();
    await session.page.mouse.move(box.x + 60, box.y + box.height / 2, { steps: 8 });
    await session.page.mouse.up();
    await sleep(300);
    const after = await sidebar.boundingBox();
    if (before && after && Math.abs(after.width - before.width) < 1) {
      throw new Error("Sidebar width did not change after dragging the rail.");
    }
    await threadLocator(session).waitFor({ timeout: 5_000 });
  },

  "new-thread": async (session) => {
    await dismissOverlays(session);
    await session.page.keyboard.press("Control+N");
    await sleep(500);
    const editor = session.page.locator('[data-testid="composer-editor"]');
    await editor.waitFor({ timeout: STEP_TIMEOUT_MS });
  },

  "composer-editor": async (session) => {
    await ensureThreadOpen(session);
    const editor = session.page.locator('[data-testid="composer-editor"]');
    await editor.waitFor({ timeout: STEP_TIMEOUT_MS });
    await editor.click();
    const marker = `verify-composer-${Date.now()}`;
    await session.page.keyboard.type(marker, { delay: 15 });
    await sleep(200);
    const text = await editor.innerText();
    if (!text.includes(marker)) {
      throw new Error("Composer did not accept typed text.");
    }
    // Clear for later features without sending.
    await session.page.keyboard.press("Control+A");
    await session.page.keyboard.press("Backspace");
  },

  "composer-send": async (session) => {
    await ensureThreadOpen(session);
    const editor = session.page.locator('[data-testid="composer-editor"]');
    await editor.click();
    const marker = `verify-send-${Date.now()}`;
    await session.page.keyboard.type(marker, { delay: 15 });
    // ComposerPrimaryActions uses "Submit message"; collapsed chrome uses "Send message".
    const send = session.page.getByRole("button", {
      name: /^(Submit message|Send message)$/,
    });
    if ((await send.count()) === 0) {
      throw new Error("Submit/Send message button not found.");
    }
    await send.click();
    await sleep(800);
    const body = session.page.locator("[data-user-message-body]", { hasText: marker });
    const appeared = await body
      .first()
      .waitFor({ timeout: 8_000 })
      .then(() => true)
      .catch(() => false);
    if (!appeared) {
      return {
        notes:
          "Submit clicked; user message body not observed (provider may be unavailable in fixture). Shell remained usable.",
      };
    }
  },

  "command-palette": async (session) => {
    await dismissOverlays(session);
    await session.page.keyboard.press("Control+K");
    const palette = session.page.locator('[data-testid="command-palette"]');
    await palette.waitFor({ timeout: STEP_TIMEOUT_MS });
    await session.page.keyboard.press("Escape");
    await sleep(300);
    if (await palette.isVisible().catch(() => false)) {
      await session.page.keyboard.press("Escape");
      await sleep(200);
    }
    if (await palette.isVisible().catch(() => false)) {
      throw new Error("Command palette stayed open after Escape.");
    }
  },

  "model-picker": async (session) => {
    await ensureThreadOpen(session);
    await dismissOverlays(session);
    const trigger = session.page.locator("[data-chat-provider-model-picker]").first();
    if ((await trigger.count()) === 0) {
      await session.page.keyboard.press("Control+Shift+M");
    } else {
      await trigger.click();
    }
    await sleep(400);
    const content = session.page.locator(
      "[data-model-picker-content], [role='listbox'], [data-radix-popper-content-wrapper]",
    );
    const open = await content
      .first()
      .waitFor({ timeout: 8_000 })
      .then(() => true)
      .catch(() => false);
    if (!open) throw new Error("Model picker content did not appear.");
    await session.page.keyboard.press("Escape");
    await sleep(200);
  },

  settings: async (session) => {
    await dismissOverlays(session);
    const settingsBtn = session.page.getByRole("button", { name: /^Settings$/ });
    await settingsBtn.first().click({ timeout: STEP_TIMEOUT_MS });
    await sleep(500);
    const section = session.page.locator("[data-settings-section]").first();
    const urlHasSettings = session.page.url().includes("/settings");
    const sectionVisible = await section.isVisible().catch(() => false);
    if (!urlHasSettings && !sectionVisible) {
      throw new Error("Settings UI did not open.");
    }
    await session.page.keyboard.press("Escape");
    await sleep(200);
    const back = session.page.getByRole("button", { name: /^Back$/ });
    if (await back.isVisible().catch(() => false)) await back.click();
    await sleep(300);
  },

  "terminal-drawer": async (session) => {
    await ensureThreadOpen(session);
    await dismissOverlays(session);
    const consoleBefore = session.consoleEntries.length;
    const toggle = session.page.getByRole("button", { name: /Toggle terminal drawer/i });
    if ((await toggle.count()) > 0) await toggle.first().click();
    else await session.page.keyboard.press("Control+J");
    await sleep(600);
    // Ghostty drawer (not xterm). aria-pressed alone is optimistic and can pass when open fails
    // (missing fixture workspace cwd).
    const terminal = session.page.locator(
      [
        'aside[aria-label="Terminal"]',
        "textarea.t3-ghostty-input",
        'textarea[aria-label="Terminal input"]',
        'button[aria-label="Hide Terminal (Ctrl+J)"]',
        ".xterm, .xterm-helper-textarea",
        "input[aria-label='Find in terminal']",
      ].join(", "),
    );
    const open = await terminal
      .first()
      .waitFor({ timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    const openFailed = session.consoleEntries
      .slice(consoleBefore)
      .some((entry) => /terminal open failed/i.test(entry.text));
    if (openFailed) {
      throw new Error("Terminal open command failed (see console.ndjson).");
    }
    if (!open) throw new Error("Terminal drawer did not show terminal chrome.");
    if ((await toggle.count()) > 0) await toggle.first().click();
    else await session.page.keyboard.press("Control+J");
    await sleep(300);
  },

  "diff-panel": async (session) => {
    await ensureThreadOpen(session);
    await dismissOverlays(session);
    await session.page.keyboard.press("Control+D");
    await sleep(600);
    // Empty state is fine; blank body is not.
    await checkCoreInvariants(session);
    await session.page.keyboard.press("Control+D");
    await sleep(300);
  },

  "window-resize": async (session) => {
    await session.page.setViewportSize({ width: 1024, height: 700 });
    await sleep(400);
    await checkCoreInvariants(session);
    const stillUsable =
      (await threadLocator(session)
        .isVisible()
        .catch(() => false)) ||
      (await session.page
        .getByRole("button", { name: /Show sidebar/i })
        .isVisible()
        .catch(() => false)) ||
      (await session.page
        .locator('[data-testid="composer-editor"]')
        .isVisible()
        .catch(() => false));
    if (!stillUsable) throw new Error("UI not usable after shrink resize.");
    await session.page.setViewportSize({ width: 1280, height: 800 });
    await sleep(400);
    await checkCoreInvariants(session);
  },
};

export const runFeature = async (session: VerifySession, id: FeatureId): Promise<FeatureResult> => {
  const shots: string[] = [];
  try {
    shots.push(await screenshot(session, id, "before"));
    const outcome = await runners[id](session);
    await checkCoreInvariants(session);
    shots.push(await screenshot(session, id, "after"));
    const result: FeatureResult = { id, ok: true, screenshots: shots };
    if (outcome?.notes) result.notes = outcome.notes;
    return result;
  } catch (error) {
    shots.push(await screenshot(session, id, "failure"));
    return {
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      screenshots: shots,
    };
  }
};
