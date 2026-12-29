#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- standalone verify harness
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeChildProcess from "node:child_process";
import {
  defaultAppDir,
  desktopBuildReady,
  launchSession,
  resolveElectronExecutable,
  stopSession,
} from "./launch.ts";
import { FEATURE_IDS, runFeature } from "./features.ts";
import { startScreencast } from "./capture.ts";
import { runProperty } from "./property.ts";
import {
  SEEDED_THREAD_TITLE,
  type FeatureId,
  type FeatureResult,
  type VerifySession,
} from "./types.ts";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");

const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    "artifacts-dir": { type: "string" },
    executable: { type: "string" },
    app: { type: "string" },
    seed: { type: "string" },
    "no-video": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

const command = positionals[0] ?? "help";

const usage = () => {
  console.log(`Usage:
  node --experimental-strip-types scripts/verify/cli.ts <command> [args]

Commands:
  list                         List feature IDs
  doctor                       Check whether this machine can drive Electron
  run <feature-id>             Run one mapped feature
  all                          Run every mapped feature in one session
  property [--seed N]          Seeded random UI action sequences + invariants
  cleanup                      Kill a stranded verify Electron PID

Flags:
  --artifacts-dir <path>       Default: artifacts/verify/<timestamp>
  --executable <path>          Electron binary (default: apps/desktop electron)
  --app <path>                 Unpackaged app dir (default: apps/desktop)
  --seed <n>                   Property seed (default: 42)
  --no-video                   Skip CDP screencast capture
`);
};

const artifactsDirFor = () =>
  NodePath.resolve(
    values["artifacts-dir"] ??
      NodePath.join(repoRoot, "artifacts/verify", new Date().toISOString().replace(/[:.]/g, "-")),
  );

const printResult = (result: FeatureResult) => {
  const status = result.ok ? "PASS" : "FAIL";
  console.log(
    `${status}  ${result.id}${result.error ? ` — ${result.error}` : ""}${result.notes ? ` (${result.notes})` : ""}`,
  );
};

const writeReport = (artifactsDir: string, payload: Record<string, unknown>) => {
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(artifactsDir, "report.json"),
    JSON.stringify(payload, null, 2) + "\n",
  );
};

const doctor = () => {
  const issues: string[] = [];
  let executable: string | undefined;
  try {
    executable = values.executable ?? resolveElectronExecutable();
    if (!NodeFS.existsSync(executable)) issues.push(`Electron binary missing: ${executable}`);
    else console.log(`electron: ${executable}`);
  } catch (error) {
    issues.push(`Electron resolve failed: ${error instanceof Error ? error.message : error}`);
  }

  const appDir = values.app ? NodePath.resolve(values.app) : defaultAppDir();
  console.log(`app: ${appDir}`);
  if (!desktopBuildReady(appDir)) {
    issues.push(`Desktop build missing under ${appDir}/dist-electron (run: vp run build:desktop)`);
  } else {
    console.log("desktop build: ok");
  }

  const fixture = NodePath.join(repoRoot, "scripts/fixtures/desktop-launch/statev2.sqlite");
  if (!NodeFS.existsSync(fixture)) issues.push(`Fixture DB missing: ${fixture}`);
  else console.log(`fixture: ${fixture}`);

  const xvfb = NodeChildProcess.spawnSync("which", ["xvfb-run"], { encoding: "utf8" });
  if (xvfb.status === 0) console.log(`xvfb-run: ${xvfb.stdout.trim()}`);
  else console.log("xvfb-run: not found (required on headless Linux)");

  const ffmpeg = NodeChildProcess.spawnSync("which", ["ffmpeg"], { encoding: "utf8" });
  if (ffmpeg.status === 0) console.log(`ffmpeg: ${ffmpeg.stdout.trim()}`);
  else console.log("ffmpeg: not found (video optional)");

  console.log(`seeded thread title: ${SEEDED_THREAD_TITLE}`);
  if (issues.length) {
    for (const issue of issues) console.error(`doctor FAIL: ${issue}`);
    process.exitCode = 1;
    return;
  }
  console.log("doctor PASS");
};

const withSession = async (
  artifactsDir: string,
  run: (session: VerifySession, screencastPath?: string) => Promise<void>,
) => {
  const executable = values.executable ?? resolveElectronExecutable();
  const appDir = values.app ? NodePath.resolve(values.app) : defaultAppDir();
  if (!desktopBuildReady(appDir) && !values.executable) {
    throw new Error(`Desktop build missing. Run vp run build:desktop (looked in ${appDir}).`);
  }

  const session = await launchSession({
    executable,
    appDir,
    artifactsDir,
    video: !values["no-video"],
  });

  let screencast: Awaited<ReturnType<typeof startScreencast>> | undefined;
  if (!values["no-video"]) {
    screencast = await startScreencast(session.page, artifactsDir);
  }

  try {
    let videoPath: string | undefined;
    await run(session, undefined);
    if (screencast) videoPath = await screencast.stop();
    if (videoPath) console.log(`video: ${videoPath}`);
  } finally {
    await stopSession(session);
  }
};

const cleanup = () => {
  const dir = values["artifacts-dir"] ? NodePath.resolve(values["artifacts-dir"]) : undefined;
  if (!dir) {
    console.error("cleanup requires --artifacts-dir pointing at a prior run");
    process.exitCode = 1;
    return;
  }
  const pidFile = NodePath.join(dir, "electron.pid");
  if (!NodeFS.existsSync(pidFile)) {
    console.log("No electron.pid; nothing to clean.");
    return;
  }
  const pid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
  if (!Number.isFinite(pid)) {
    console.error("Invalid PID file");
    process.exitCode = 1;
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
    console.log(`Sent SIGTERM to ${pid}`);
  } catch (error) {
    console.log(`PID ${pid} already gone (${error instanceof Error ? error.message : error})`);
  }
};

const main = async () => {
  if (values.help || command === "help") {
    usage();
    return;
  }

  if (command === "list") {
    for (const id of FEATURE_IDS) console.log(id);
    return;
  }

  if (command === "doctor") {
    doctor();
    return;
  }

  if (command === "cleanup") {
    cleanup();
    return;
  }

  const artifactsDir = artifactsDirFor();
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  console.log(`artifacts: ${artifactsDir}`);

  if (command === "run") {
    const id = positionals[1] as FeatureId | undefined;
    if (!id || !FEATURE_IDS.includes(id)) {
      console.error(`Unknown feature. Choose one of:\n${FEATURE_IDS.join("\n")}`);
      process.exitCode = 1;
      return;
    }
    let result: FeatureResult | undefined;
    await withSession(artifactsDir, async (session) => {
      result = await runFeature(session, id);
      printResult(result);
    });
    writeReport(artifactsDir, {
      command: "run",
      feature: id,
      result,
      at: new Date().toISOString(),
    });
    if (!result?.ok) process.exitCode = 1;
    return;
  }

  if (command === "all") {
    const results: FeatureResult[] = [];
    await withSession(artifactsDir, async (session) => {
      for (const id of FEATURE_IDS) {
        const result = await runFeature(session, id);
        results.push(result);
        printResult(result);
      }
    });
    const passed = results.filter((r) => r.ok).length;
    const failed = results.length - passed;
    writeReport(artifactsDir, {
      command: "all",
      passed,
      failed,
      results,
      at: new Date().toISOString(),
    });
    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
    return;
  }

  if (command === "property") {
    const seed = Number(values.seed ?? "42");
    if (!Number.isFinite(seed)) {
      console.error("--seed must be a number");
      process.exitCode = 1;
      return;
    }
    let report;
    await withSession(artifactsDir, async (session) => {
      // Warm the shell first.
      await runFeature(session, "app-launch");
      report = await runProperty(session, { seed });
      console.log(
        report.ok
          ? `PASS  property (seed=${seed})`
          : `FAIL  property (seed=${seed}) — ${report.error}`,
      );
      if (report.failingSequence?.length) {
        console.log(`repro sequence: ${report.failingSequence.join(" -> ")}`);
      }
    });
    writeReport(artifactsDir, {
      command: "property",
      report,
      at: new Date().toISOString(),
    });
    if (!report || !(report as { ok: boolean }).ok) process.exitCode = 1;
    return;
  }

  console.error(`Unknown command: ${command}`);
  usage();
  process.exitCode = 1;
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
