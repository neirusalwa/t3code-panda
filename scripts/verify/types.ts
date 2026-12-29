// oxlint-disable effecttsgo/node-builtin-import -- standalone verify harness
import type { Browser, Page } from "playwright-core";
import type * as NodeChildProcess from "node:child_process";

export type FeatureId =
  | "app-launch"
  | "sidebar-thread-list"
  | "sidebar-thread-select"
  | "sidebar-toggle"
  | "sidebar-resize"
  | "new-thread"
  | "composer-editor"
  | "composer-send"
  | "command-palette"
  | "model-picker"
  | "settings"
  | "terminal-drawer"
  | "diff-panel"
  | "window-resize";

export type FeatureResult = {
  id: FeatureId;
  ok: boolean;
  error?: string;
  notes?: string;
  screenshots: string[];
};

export type ConsoleEntry = {
  at: string;
  type: string;
  text: string;
};

export type LongTaskEntry = {
  at: string;
  duration: number;
  name: string;
};

export type VerifySession = {
  page: Page;
  browser: Browser;
  child: NodeChildProcess.ChildProcess;
  artifactsDir: string;
  t3Home: string;
  tempRoot: string;
  consoleEntries: ConsoleEntry[];
  longTasks: LongTaskEntry[];
  pageErrors: string[];
};

export type LaunchOptions = {
  executable: string;
  appDir?: string;
  artifactsDir: string;
  video: boolean;
};

export const SEEDED_THREAD_TITLE = "Release launch check";
export const SEEDED_THREAD_MESSAGE = "The release opens and shows this thread.";
/** Matches `projection_projects.workspace_root` in `scripts/fixtures/desktop-launch/statev2.sqlite`. */
export const SEEDED_WORKSPACE_ROOT = "/tmp/t3-launch-check-workspace";
export const STEP_TIMEOUT_MS = 60_000;
