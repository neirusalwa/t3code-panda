// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers -- standalone verify harness
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { CDPSession, Page } from "playwright-core";
import type { VerifySession } from "./types.ts";

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const screenshot = async (session: VerifySession, featureId: string, label: string) => {
  const dir = NodePath.join(session.artifactsDir, "screenshots", featureId);
  NodeFS.mkdirSync(dir, { recursive: true });
  const path = NodePath.join(dir, `${label}.png`);
  await session.page.screenshot({ path, timeout: 10_000 }).catch((error) => {
    console.error(`Screenshot failed for ${featureId}/${label}:`, error);
  });
  return path;
};

type ScreencastHandle = {
  stop: () => Promise<string | undefined>;
};

/** CDP screencast → MP4 via ffmpeg image2pipe when available. */
export const startScreencast = async (
  page: Page,
  artifactsDir: string,
): Promise<ScreencastHandle | undefined> => {
  let cdp: CDPSession;
  try {
    cdp = await page.context().newCDPSession(page);
  } catch {
    return undefined;
  }

  const framesDir = NodePath.join(artifactsDir, "screencast-frames");
  NodeFS.mkdirSync(framesDir, { recursive: true });
  let frameIndex = 0;
  let running = true;

  const onFrame = async (event: { data: string; sessionId: number }) => {
    if (!running) return;
    const file = NodePath.join(framesDir, `frame-${String(frameIndex).padStart(5, "0")}.jpg`);
    frameIndex += 1;
    NodeFS.writeFileSync(file, Buffer.from(event.data, "base64"));
    await cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
  };

  cdp.on("Page.screencastFrame", onFrame);
  await cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality: 60,
    everyNthFrame: 2,
  });

  return {
    stop: async () => {
      running = false;
      await cdp.send("Page.stopScreencast").catch(() => {});
      await cdp.detach().catch(() => {});
      if (frameIndex < 2) return undefined;
      const out = NodePath.join(artifactsDir, "video.mp4");
      const result = NodeChildProcess.spawnSync(
        "ffmpeg",
        [
          "-y",
          "-framerate",
          "5",
          "-i",
          NodePath.join(framesDir, "frame-%05d.jpg"),
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          out,
        ],
        { encoding: "utf8" },
      );
      if (result.status !== 0) {
        console.error("ffmpeg screencast encode failed:", result.stderr?.slice(-400));
        return undefined;
      }
      NodeFS.rmSync(framesDir, { recursive: true, force: true });
      return out;
    },
  };
};
