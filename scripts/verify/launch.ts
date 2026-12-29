// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- standalone verify harness: spawns Electron, prints progress, uses plain deadlines
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { chromium } from "playwright-core";
import {
  SEEDED_WORKSPACE_ROOT,
  STEP_TIMEOUT_MS,
  type LaunchOptions,
  type VerifySession,
} from "./types.ts";

const hasXvfbRun = () =>
  NodeChildProcess.spawnSync("which", ["xvfb-run"], { encoding: "utf8" }).status === 0;

const require = NodeModule.createRequire(import.meta.url);
const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const FIXTURE_DB = NodePath.join(repoRoot, "scripts/fixtures/desktop-launch/statev2.sqlite");

/** Fixture projects point at a fixed path; create it so terminal/cwd checks match a real install. */
const ensureSeededWorkspace = () => {
  NodeFS.mkdirSync(SEEDED_WORKSPACE_ROOT, { recursive: true });
  const marker = NodePath.join(SEEDED_WORKSPACE_ROOT, "README.md");
  if (!NodeFS.existsSync(marker)) {
    NodeFS.writeFileSync(marker, "T3 Code verify fixture workspace\n");
  }
};

export const resolveElectronExecutable = (): string => {
  try {
    return require(NodePath.join(repoRoot, "apps/desktop/node_modules/electron")) as string;
  } catch {
    return require(NodePath.join(repoRoot, "node_modules/electron")) as string;
  }
};

export const defaultAppDir = () => NodePath.join(repoRoot, "apps/desktop");

export const desktopBuildReady = (appDir = defaultAppDir()) =>
  NodeFS.existsSync(NodePath.join(appDir, "dist-electron/boot.cjs")) ||
  NodeFS.existsSync(NodePath.join(appDir, "dist-electron/main.cjs"));

const SOFTWARE_RENDER_FLAGS = [
  "--disable-gpu",
  "--use-gl=swiftshader",
  "--disable-dev-shm-usage",
  "--no-sandbox",
  "--remote-debugging-port=0",
];

const waitForDevToolsEndpoint = (child: NodeChildProcess.ChildProcess) =>
  new Promise<string>((resolve, reject) => {
    let output = "";
    let settled = false;
    const onData = (chunk: Buffer) => {
      process.stderr.write(chunk);
      output += chunk.toString();
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(output);
      if (match?.[1] && !settled) {
        settled = true;
        clearTimeout(timer);
        child.off("exit", onExit);
        resolve(match[1]);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      clearTimeout(timer);
      reject(new Error(`The app exited (code ${code}, signal ${signal}) before DevTools opened.`));
    };
    const onError = (error: Error) => {
      if (settled) return;
      clearTimeout(timer);
      child.off("exit", onExit);
      reject(error);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      child.off("exit", onExit);
      reject(new Error(`DevTools did not open within ${STEP_TIMEOUT_MS}ms.`));
    }, STEP_TIMEOUT_MS);
    // Electron may print the endpoint on stdout or stderr depending on the wrapper (xvfb-run).
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });

const spawnElectron = (options: {
  executable: string;
  appDir?: string;
  env: NodeJS.ProcessEnv;
}) => {
  const args = [
    ...(options.appDir ? [NodePath.resolve(options.appDir)] : []),
    ...SOFTWARE_RENDER_FLAGS,
  ];
  // Cloud VMs often have a stale DISPLAY; match CI and wrap with xvfb-run when present.
  const useXvfb = hasXvfbRun() && process.env.VERIFY_NO_XVFB !== "1";
  if (useXvfb) {
    return NodeChildProcess.spawn("xvfb-run", ["-a", options.executable, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env,
      detached: true,
    });
  }
  return NodeChildProcess.spawn(options.executable, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: options.env,
    detached: true,
  });
};

export const launchSession = async (options: LaunchOptions): Promise<VerifySession> => {
  NodeFS.mkdirSync(options.artifactsDir, { recursive: true });
  const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-verify-"));
  const t3Home = NodePath.join(tempRoot, "t3");
  NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
  NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
  ensureSeededWorkspace();

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_CONFIG_HOME: NodePath.join(tempRoot, ".config"),
    XDG_DATA_HOME: NodePath.join(tempRoot, ".local/share"),
    T3CODE_HOME: t3Home,
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_DISABLE_AUTO_UPDATE: "true",
  };

  const child = spawnElectron({
    executable: options.executable,
    ...(options.appDir ? { appDir: options.appDir } : {}),
    env,
  });
  if (child.pid !== undefined) {
    NodeFS.writeFileSync(NodePath.join(options.artifactsDir, "electron.pid"), String(child.pid));
  }

  const endpoint = await waitForDevToolsEndpoint(child);
  const browser = await chromium.connectOverCDP(endpoint, { timeout: STEP_TIMEOUT_MS });
  const context = browser.contexts()[0];
  if (!context) throw new Error("The app exposed no browser context over DevTools.");
  const page =
    context.pages()[0] ?? (await context.waitForEvent("page", { timeout: STEP_TIMEOUT_MS }));

  const consoleEntries: VerifySession["consoleEntries"] = [];
  const pageErrors: string[] = [];
  const longTasks: VerifySession["longTasks"] = [];

  page.on("console", (msg) => {
    consoleEntries.push({
      at: new Date().toISOString(),
      type: msg.type(),
      text: msg.text(),
    });
  });
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });

  await page.addInitScript(() => {
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const w = window as unknown as {
            __t3VerifyLongTasks?: Array<{ at: string; duration: number; name: string }>;
          };
          w.__t3VerifyLongTasks ??= [];
          w.__t3VerifyLongTasks.push({
            at: new Date().toISOString(),
            duration: entry.duration,
            name: entry.name,
          });
        }
      });
      observer.observe({ type: "longtask", buffered: true });
    } catch {
      // longtask observer unsupported
    }
  });

  return {
    page,
    browser,
    child,
    artifactsDir: options.artifactsDir,
    t3Home,
    tempRoot,
    consoleEntries,
    longTasks,
    pageErrors,
  };
};

export const drainLongTasks = async (session: VerifySession) => {
  const found = await session.page
    .evaluate(() => {
      const w = window as unknown as {
        __t3VerifyLongTasks?: Array<{ at: string; duration: number; name: string }>;
      };
      const items = w.__t3VerifyLongTasks ?? [];
      w.__t3VerifyLongTasks = [];
      return items;
    })
    .catch(() => []);
  session.longTasks.push(...found);
};

export const stopSession = async (session: VerifySession) => {
  await drainLongTasks(session);
  NodeFS.writeFileSync(
    NodePath.join(session.artifactsDir, "console.ndjson"),
    session.consoleEntries.map((e) => JSON.stringify(e)).join("\n") +
      (session.consoleEntries.length ? "\n" : ""),
  );
  NodeFS.writeFileSync(
    NodePath.join(session.artifactsDir, "longtasks.ndjson"),
    session.longTasks.map((e) => JSON.stringify(e)).join("\n") +
      (session.longTasks.length ? "\n" : ""),
  );
  if (session.pageErrors.length) {
    NodeFS.writeFileSync(
      NodePath.join(session.artifactsDir, "page-errors.txt"),
      session.pageErrors.join("\n") + "\n",
    );
  }

  const child = session.child;
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  }
  await session.browser.close().catch(() => {});
  NodeFS.rmSync(session.tempRoot, { recursive: true, force: true, maxRetries: 5 });
  try {
    NodeFS.unlinkSync(NodePath.join(session.artifactsDir, "electron.pid"));
  } catch {
    // already gone
  }
};
