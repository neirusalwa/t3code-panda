import type { DesktopWindowMaterial } from "@t3tools/contracts/ipc";
import type * as Electron from "electron";

import { MACOS_TAHOE_DARWIN_MAJOR, parseDarwinMajorVersion } from "./WindowMaterial.ts";

export type MacMaterialKoffi = Pick<typeof import("koffi"), "load">;
export type MacMaterialKoffiLoader = () => Promise<MacMaterialKoffi>;

type ObjcPtr = bigint | number;

const LIBOBJC_PATH = "/usr/lib/libobjc.A.dylib";
const NULL_PTR = 0n;
const NS_WINDOW_BELOW = -1;
const GLASS_STYLE_REGULAR = 0;

interface ObjcRuntime {
  readonly objc_getClass: (name: string) => unknown;
  readonly sel_registerName: (name: string) => unknown;
  readonly msgSendPtr0: (target: ObjcPtr, sel: ObjcPtr) => unknown;
  readonly msgSendVoid0: (target: ObjcPtr, sel: ObjcPtr) => void;
  readonly msgSendBool1Ptr: (target: ObjcPtr, sel: ObjcPtr, arg: ObjcPtr) => boolean;
  readonly msgSendVoid1Bool: (target: ObjcPtr, sel: ObjcPtr, arg: boolean) => void;
  readonly msgSendVoid1Ptr: (target: ObjcPtr, sel: ObjcPtr, arg: ObjcPtr) => void;
  readonly msgSendVoid1Int64: (target: ObjcPtr, sel: ObjcPtr, arg: number) => void;
  readonly msgSendVoid1Double: (target: ObjcPtr, sel: ObjcPtr, arg: number) => void;
  readonly msgSendPtr1Ptr: (target: ObjcPtr, sel: ObjcPtr, arg: ObjcPtr) => unknown;
  readonly msgSendVoid3AddSubview: (
    target: ObjcPtr,
    sel: ObjcPtr,
    view: ObjcPtr,
    positioned: number,
    relativeTo: ObjcPtr,
  ) => void;
}

interface AttachedGlassRecord {
  readonly glassView: ObjcPtr;
  readonly nsWindow: ObjcPtr | null;
  readonly opaqueCleared: boolean;
  readonly runtime: ObjcRuntime;
}

export type MacMaterialWindow = Pick<Electron.BrowserWindow, "isDestroyed" | "setBackgroundColor"> &
  Partial<Pick<Electron.BrowserWindow, "setVibrancy" | "getNativeWindowHandle" | "once">>;

const attachedGlassViews = new WeakMap<MacMaterialWindow, AttachedGlassRecord>();
const windowMaterialGenerations = new WeakMap<MacMaterialWindow, number>();

let cachedDefaultKoffi: Promise<MacMaterialKoffi> | undefined;
let cachedDefaultObjc: Promise<ObjcRuntime> | undefined;
let cachedLiquidGlassAvailable: boolean | undefined;

function isValidPtr(value: unknown): value is ObjcPtr {
  return (
    (typeof value === "bigint" && value !== 0n) ||
    (typeof value === "number" && value !== 0 && Number.isFinite(value))
  );
}

function loadDefaultKoffi(): Promise<MacMaterialKoffi> {
  cachedDefaultKoffi ??= import("koffi").catch((error: unknown) => {
    cachedDefaultKoffi = undefined;
    throw error;
  });
  return cachedDefaultKoffi;
}

function bindObjcRuntime(koffi: MacMaterialKoffi): ObjcRuntime {
  const objc = koffi.load(LIBOBJC_PATH);
  return {
    objc_getClass: objc.func("objc_getClass", "uintptr_t", ["str"]),
    sel_registerName: objc.func("sel_registerName", "uintptr_t", ["str"]),
    // Non-variadic objc_msgSend bindings per exact signature preserve arm64/x64 register ABI.
    msgSendPtr0: objc.func("objc_msgSend", "uintptr_t", ["uintptr_t", "uintptr_t"]),
    msgSendVoid0: objc.func("objc_msgSend", "void", ["uintptr_t", "uintptr_t"]),
    msgSendBool1Ptr: objc.func("objc_msgSend", "bool", ["uintptr_t", "uintptr_t", "uintptr_t"]),
    msgSendVoid1Bool: objc.func("objc_msgSend", "void", ["uintptr_t", "uintptr_t", "bool"]),
    msgSendVoid1Ptr: objc.func("objc_msgSend", "void", ["uintptr_t", "uintptr_t", "uintptr_t"]),
    msgSendVoid1Int64: objc.func("objc_msgSend", "void", ["uintptr_t", "uintptr_t", "int64"]),
    msgSendVoid1Double: objc.func("objc_msgSend", "void", ["uintptr_t", "uintptr_t", "double"]),
    msgSendPtr1Ptr: objc.func("objc_msgSend", "uintptr_t", ["uintptr_t", "uintptr_t", "uintptr_t"]),
    msgSendVoid3AddSubview: objc.func("objc_msgSend", "void", [
      "uintptr_t",
      "uintptr_t",
      "uintptr_t",
      "int64",
      "uintptr_t",
    ]),
  };
}

async function getObjcRuntime(loadKoffi?: MacMaterialKoffiLoader): Promise<ObjcRuntime> {
  if (loadKoffi !== undefined) {
    return bindObjcRuntime(await loadKoffi());
  }
  cachedDefaultObjc ??= loadDefaultKoffi()
    .then(bindObjcRuntime)
    .catch((error: unknown) => {
      cachedDefaultObjc = undefined;
      throw error;
    });
  return cachedDefaultObjc;
}

function registerSelector(runtime: ObjcRuntime, name: string): ObjcPtr {
  const selector = runtime.sel_registerName(name);
  if (!isValidPtr(selector)) {
    throw new Error(`Could not register Objective-C selector ${name}`);
  }
  return selector;
}

function selectorIfResponds(
  runtime: ObjcRuntime,
  selRespondsToSelector: ObjcPtr,
  target: ObjcPtr,
  name: string,
): ObjcPtr | null {
  const selector = registerSelector(runtime, name);
  return runtime.msgSendBool1Ptr(target, selRespondsToSelector, selector) ? selector : null;
}

function readContentViewHandle(window: MacMaterialWindow): bigint | null {
  if (typeof window.getNativeWindowHandle !== "function") return null;
  const handle = window.getNativeWindowHandle();
  if (!Buffer.isBuffer(handle) || handle.length !== 8) return null;
  const ptr = handle.readBigUInt64LE(0);
  return ptr === 0n ? null : ptr;
}

function detachGlassView(window: MacMaterialWindow, restoreOpaque: boolean): void {
  const record = attachedGlassViews.get(window);
  if (record === undefined) return;
  attachedGlassViews.delete(window);

  const { glassView, nsWindow, opaqueCleared, runtime } = record;
  try {
    const selRespondsToSelector = registerSelector(runtime, "respondsToSelector:");
    const selRemove = selectorIfResponds(
      runtime,
      selRespondsToSelector,
      glassView,
      "removeFromSuperview",
    );
    if (selRemove !== null) {
      runtime.msgSendVoid0(glassView, selRemove);
    }
    const selRelease = selectorIfResponds(runtime, selRespondsToSelector, glassView, "release");
    if (selRelease !== null) {
      runtime.msgSendVoid0(glassView, selRelease);
    } else {
      runtime.msgSendVoid0(glassView, registerSelector(runtime, "release"));
    }
    if (restoreOpaque && opaqueCleared && nsWindow !== null) {
      const selSetOpaque = selectorIfResponds(
        runtime,
        selRespondsToSelector,
        nsWindow,
        "setOpaque:",
      );
      if (selSetOpaque !== null) {
        runtime.msgSendVoid1Bool(nsWindow, selSetOpaque, true);
      }
    }
  } catch {
    // Best-effort teardown when window or Objective-C runtime is unavailable.
  }
}

export async function isMacLiquidGlassAvailable(
  platform: NodeJS.Platform,
  osRelease: string,
  loadKoffi?: MacMaterialKoffiLoader,
): Promise<boolean> {
  if (platform !== "darwin") return false;
  const darwinMajor = parseDarwinMajorVersion(osRelease);
  if (darwinMajor === null || darwinMajor < MACOS_TAHOE_DARWIN_MAJOR) return false;

  if (loadKoffi === undefined) {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Native libobjc loading is gated to darwin unless a test loader is injected.
    if (process.platform !== "darwin") return false;
    if (cachedLiquidGlassAvailable !== undefined) return cachedLiquidGlassAvailable;
  }

  try {
    const runtime = await getObjcRuntime(loadKoffi);
    const available = isValidPtr(runtime.objc_getClass("NSGlassEffectView"));
    if (loadKoffi === undefined) {
      cachedLiquidGlassAvailable = available;
    }
    return available;
  } catch {
    if (loadKoffi === undefined) {
      cachedLiquidGlassAvailable = false;
    }
    return false;
  }
}

const PINNED_ANCHORS = ["leadingAnchor", "trailingAnchor", "topAnchor", "bottomAnchor"] as const;

export async function applyMacWindowMaterial(
  window: MacMaterialWindow,
  active: DesktopWindowMaterial,
  shouldUseDarkColors: boolean,
  loadKoffi?: MacMaterialKoffiLoader,
): Promise<DesktopWindowMaterial> {
  if (window.isDestroyed()) return active;

  const generation = (windowMaterialGenerations.get(window) ?? 0) + 1;
  windowMaterialGenerations.set(window, generation);

  const setVibrancy = (value: "under-window" | null) => {
    if (typeof window.setVibrancy === "function") {
      window.setVibrancy(value);
    }
  };

  if (active === "none") {
    detachGlassView(window, true);
    setVibrancy(null);
    window.setBackgroundColor(shouldUseDarkColors ? "#000000" : "#ffffff");
    return "none";
  }

  if (active === "vibrancy") {
    detachGlassView(window, false);
    window.setBackgroundColor("#00000000");
    setVibrancy("under-window");
    return "vibrancy";
  }

  if (active !== "liquid-glass") {
    detachGlassView(window, true);
    setVibrancy(null);
    window.setBackgroundColor(shouldUseDarkColors ? "#000000" : "#ffffff");
    return "none";
  }

  setVibrancy(null);
  window.setBackgroundColor("#00000000");

  if (attachedGlassViews.has(window)) {
    return "liquid-glass";
  }

  const fallbackToVibrancy = (): DesktopWindowMaterial => {
    if (!window.isDestroyed() && windowMaterialGenerations.get(window) === generation) {
      window.setBackgroundColor("#00000000");
      setVibrancy("under-window");
    }
    return "vibrancy";
  };

  // oxlint-disable-next-line t3code/no-global-process-runtime -- Native libobjc loading is gated to darwin unless a test loader is injected.
  if (loadKoffi === undefined && process.platform !== "darwin") {
    return fallbackToVibrancy();
  }

  let runtime: ObjcRuntime | undefined;
  let glassView: ObjcPtr | null = null;
  let addedToSuperview = false;

  try {
    // Load the Objective-C runtime before acquiring the native NSView* so no pointer is held across an await.
    runtime = await getObjcRuntime(loadKoffi);
    if (window.isDestroyed() || windowMaterialGenerations.get(window) !== generation) {
      return active;
    }
    if (attachedGlassViews.has(window)) {
      return "liquid-glass";
    }

    const contentView = readContentViewHandle(window);
    if (contentView === null) {
      return fallbackToVibrancy();
    }

    const glassClass = runtime.objc_getClass("NSGlassEffectView");
    if (!isValidPtr(glassClass)) {
      return fallbackToVibrancy();
    }

    const selRespondsToSelector = registerSelector(runtime, "respondsToSelector:");
    const allocated = runtime.msgSendPtr0(glassClass, registerSelector(runtime, "alloc"));
    if (!isValidPtr(allocated)) {
      return fallbackToVibrancy();
    }

    const initialized = runtime.msgSendPtr0(allocated, registerSelector(runtime, "init"));
    if (!isValidPtr(initialized)) {
      return fallbackToVibrancy();
    }
    glassView = initialized;

    let nsWindow: ObjcPtr | null = null;
    let opaqueCleared = false;
    const selWindow = selectorIfResponds(runtime, selRespondsToSelector, contentView, "window");
    if (selWindow !== null) {
      const candidateWindow = runtime.msgSendPtr0(contentView, selWindow);
      if (isValidPtr(candidateWindow)) {
        nsWindow = candidateWindow;
        const selSetOpaque = selectorIfResponds(
          runtime,
          selRespondsToSelector,
          nsWindow,
          "setOpaque:",
        );
        if (selSetOpaque !== null) {
          runtime.msgSendVoid1Bool(nsWindow, selSetOpaque, false);
          opaqueCleared = true;
        }
        const selSetBackgroundColor = selectorIfResponds(
          runtime,
          selRespondsToSelector,
          nsWindow,
          "setBackgroundColor:",
        );
        if (selSetBackgroundColor !== null) {
          const nsColorClass = runtime.objc_getClass("NSColor");
          if (isValidPtr(nsColorClass)) {
            const selClearColor = selectorIfResponds(
              runtime,
              selRespondsToSelector,
              nsColorClass,
              "clearColor",
            );
            if (selClearColor !== null) {
              const clearColor = runtime.msgSendPtr0(nsColorClass, selClearColor);
              if (isValidPtr(clearColor)) {
                runtime.msgSendVoid1Ptr(nsWindow, selSetBackgroundColor, clearColor);
              }
            }
          }
        }
      }
    }

    const selSetStyle = selectorIfResponds(runtime, selRespondsToSelector, glassView, "setStyle:");
    if (selSetStyle !== null) {
      runtime.msgSendVoid1Int64(glassView, selSetStyle, GLASS_STYLE_REGULAR);
    }

    const selSetCornerRadius = selectorIfResponds(
      runtime,
      selRespondsToSelector,
      glassView,
      "setCornerRadius:",
    );
    if (selSetCornerRadius !== null) {
      runtime.msgSendVoid1Double(glassView, selSetCornerRadius, 0);
    }

    const selSetTranslates = selectorIfResponds(
      runtime,
      selRespondsToSelector,
      glassView,
      "setTranslatesAutoresizingMaskIntoConstraints:",
    );
    if (selSetTranslates !== null) {
      runtime.msgSendVoid1Bool(glassView, selSetTranslates, false);
    }

    const selAddSubview = selectorIfResponds(
      runtime,
      selRespondsToSelector,
      contentView,
      "addSubview:positioned:relativeTo:",
    );
    if (selAddSubview === null) {
      throw new Error("NSView does not respond to addSubview:positioned:relativeTo:");
    }
    runtime.msgSendVoid3AddSubview(
      contentView,
      selAddSubview,
      glassView,
      NS_WINDOW_BELOW,
      NULL_PTR,
    );
    addedToSuperview = true;

    // Auto Layout uses pointer-only objc_msgSend calls and avoids NSRect struct-return ABI hazards.
    for (const anchorName of PINNED_ANCHORS) {
      const selGlassAnchor = selectorIfResponds(
        runtime,
        selRespondsToSelector,
        glassView,
        anchorName,
      );
      const selContentAnchor = selectorIfResponds(
        runtime,
        selRespondsToSelector,
        contentView,
        anchorName,
      );
      if (selGlassAnchor === null || selContentAnchor === null) {
        throw new Error(`Missing Auto Layout anchor ${anchorName}`);
      }
      const glassAnchor = runtime.msgSendPtr0(glassView, selGlassAnchor);
      const contentAnchor = runtime.msgSendPtr0(contentView, selContentAnchor);
      if (!isValidPtr(glassAnchor) || !isValidPtr(contentAnchor)) {
        throw new Error(`Null Auto Layout anchor ${anchorName}`);
      }
      const selConstraint = selectorIfResponds(
        runtime,
        selRespondsToSelector,
        glassAnchor,
        "constraintEqualToAnchor:",
      );
      if (selConstraint === null) {
        throw new Error("Anchor does not respond to constraintEqualToAnchor:");
      }
      const constraint = runtime.msgSendPtr1Ptr(glassAnchor, selConstraint, contentAnchor);
      if (!isValidPtr(constraint)) {
        throw new Error(`Null Auto Layout constraint for ${anchorName}`);
      }
      const selSetActive = selectorIfResponds(
        runtime,
        selRespondsToSelector,
        constraint,
        "setActive:",
      );
      if (selSetActive === null) {
        throw new Error("Constraint does not respond to setActive:");
      }
      runtime.msgSendVoid1Bool(constraint, selSetActive, true);
    }

    attachedGlassViews.set(window, {
      glassView,
      nsWindow,
      opaqueCleared,
      runtime,
    });
    if (typeof window.once === "function") {
      window.once("closed", () => {
        detachGlassView(window, false);
      });
    }
    return "liquid-glass";
  } catch {
    if (runtime !== undefined && glassView !== null) {
      try {
        const selRespondsToSelector = registerSelector(runtime, "respondsToSelector:");
        if (addedToSuperview) {
          const selRemove = selectorIfResponds(
            runtime,
            selRespondsToSelector,
            glassView,
            "removeFromSuperview",
          );
          if (selRemove !== null) {
            runtime.msgSendVoid0(glassView, selRemove);
          }
        }
        runtime.msgSendVoid0(glassView, registerSelector(runtime, "release"));
      } catch {
        // Ignore cleanup errors during fallback.
      }
    }
    return fallbackToVibrancy();
  }
}
