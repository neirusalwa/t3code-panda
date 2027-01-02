import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import {
  applyMacWindowMaterial,
  isMacLiquidGlassAvailable,
  type MacMaterialKoffi,
  type MacMaterialWindow,
} from "./MacWindowMaterial.ts";

interface FakeObjcCall {
  readonly target: bigint | number;
  readonly selector: string;
  readonly args: readonly unknown[];
}

function makeFakeObjcKoffi(
  options: {
    readonly hasGlassClass?: boolean;
    readonly unsupportedSelectors?: ReadonlySet<string>;
    readonly throwOnSelector?: string;
  } = {},
) {
  const hasGlassClass = options.hasGlassClass ?? true;
  const unsupportedSelectors = options.unsupportedSelectors ?? new Set<string>();
  const selectorIds = new Map<string, number>();
  const selectorNames = new Map<number, string>();
  let nextSel = 100;
  let nextConstraint = 5000;

  const CLASS_GLASS = 1000n;
  const CLASS_NSCOLOR = 1001n;
  const GLASS_ALLOC = 2000n;
  const GLASS_VIEW = 2001n;
  const NS_WINDOW = 3000n;
  const CLEAR_COLOR = 3001n;

  const calls: FakeObjcCall[] = [];
  const respondsChecks: Array<{ readonly target: bigint | number; readonly selector: string }> = [];

  const getSelectorId = (name: string): number => {
    const existing = selectorIds.get(name);
    if (existing !== undefined) return existing;
    const id = nextSel++;
    selectorIds.set(name, id);
    selectorNames.set(id, name);
    return id;
  };

  const loadKoffi = async () =>
    ({
      load: (path: string) => {
        assert.equal(path, "/usr/lib/libobjc.A.dylib");
        return {
          func: (name: string, ret: string, params: readonly string[]) => {
            if (name === "objc_getClass") {
              return (className: string) => {
                if (className === "NSGlassEffectView") return hasGlassClass ? CLASS_GLASS : 0n;
                if (className === "NSColor") return CLASS_NSCOLOR;
                return 0n;
              };
            }
            if (name === "sel_registerName") {
              return (selectorName: string) => getSelectorId(selectorName);
            }
            if (name === "objc_msgSend") {
              return (target: bigint | number, selId: number, ...args: readonly unknown[]) => {
                const selector = selectorNames.get(selId) ?? `unknown(${selId})`;
                if (selector === "respondsToSelector:") {
                  const queriedSel = selectorNames.get(args[0] as number) ?? "";
                  respondsChecks.push({ target, selector: queriedSel });
                  return !unsupportedSelectors.has(queriedSel);
                }
                if (options.throwOnSelector === selector) {
                  throw new Error(`Simulated failure on ${selector}`);
                }
                calls.push({ target, selector, args });
                if (selector === "alloc") return GLASS_ALLOC;
                if (selector === "init") return GLASS_VIEW;
                if (selector === "window") return NS_WINDOW;
                if (selector === "clearColor") return CLEAR_COLOR;
                if (
                  selector === "leadingAnchor" ||
                  selector === "trailingAnchor" ||
                  selector === "topAnchor" ||
                  selector === "bottomAnchor"
                ) {
                  return BigInt(target) * 10n + BigInt(selId);
                }
                if (selector === "constraintEqualToAnchor:") {
                  return BigInt(nextConstraint++);
                }
                if (ret === "void") return undefined;
                if (ret === "bool") return true;
                if (params.length >= 2) return 0n;
                return 0n;
              };
            }
            throw new Error(`Unexpected libobjc symbol: ${name}`);
          },
        };
      },
    }) as unknown as MacMaterialKoffi;

  return {
    loadKoffi,
    calls,
    respondsChecks,
    GLASS_VIEW,
    NS_WINDOW,
    CLEAR_COLOR,
  };
}

function makeFakeMacWindow(contentViewPtr = 0x7f000010n) {
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(contentViewPtr, 0);
  const onceListeners = new Map<string, () => void>();
  const setBackgroundColor = vi.fn();
  const setVibrancy = vi.fn();
  const once = vi.fn((event: string, listener: () => void) => {
    onceListeners.set(event, listener);
  });
  const window: MacMaterialWindow = {
    isDestroyed: () => false,
    setBackgroundColor,
    setVibrancy,
    getNativeWindowHandle: () => handle,
    once: once as unknown as NonNullable<MacMaterialWindow["once"]>,
  };
  return { window, setBackgroundColor, setVibrancy, onceListeners, contentViewPtr };
}

describe("MacWindowMaterial", () => {
  it("detects NSGlassEffectView availability only on macOS 26 Tahoe (Darwin 25+)", async () => {
    const withClass = makeFakeObjcKoffi({ hasGlassClass: true });
    const withoutClass = makeFakeObjcKoffi({ hasGlassClass: false });

    assert.isTrue(await isMacLiquidGlassAvailable("darwin", "25.0.0", withClass.loadKoffi));
    assert.isFalse(await isMacLiquidGlassAvailable("darwin", "24.4.0", withClass.loadKoffi));
    assert.isFalse(await isMacLiquidGlassAvailable("win32", "25.0.0", withClass.loadKoffi));
    assert.isFalse(await isMacLiquidGlassAvailable("darwin", "25.0.0", withoutClass.loadKoffi));
  });

  it("attaches NSGlassEffectView with respondsToSelector guards, Auto Layout, and NSWindowBelow, then detaches cleanly", async () => {
    const objc = makeFakeObjcKoffi();
    const { window, setBackgroundColor, setVibrancy, contentViewPtr } = makeFakeMacWindow();

    const active = await applyMacWindowMaterial(window, "liquid-glass", true, objc.loadKoffi);
    assert.equal(active, "liquid-glass");
    assert.deepEqual(setVibrancy.mock.calls, [[null]]);
    assert.deepEqual(setBackgroundColor.mock.calls, [["#00000000"]]);

    // Verify respondsToSelector: guarded key selectors.
    const checkedSelectors = new Set(objc.respondsChecks.map((check) => check.selector));
    for (const expected of [
      "window",
      "setOpaque:",
      "setBackgroundColor:",
      "setStyle:",
      "setCornerRadius:",
      "setTranslatesAutoresizingMaskIntoConstraints:",
      "addSubview:positioned:relativeTo:",
      "leadingAnchor",
      "trailingAnchor",
      "topAnchor",
      "bottomAnchor",
      "constraintEqualToAnchor:",
      "setActive:",
    ]) {
      assert.isTrue(checkedSelectors.has(expected), `expected respondsToSelector: for ${expected}`);
    }

    // Verify NSWindow transparency and NSWindowBelow (-1) insertion with relativeTo: null (0n).
    const addSubviewCall = objc.calls.find(
      (call) => call.selector === "addSubview:positioned:relativeTo:",
    );
    assert.isDefined(addSubviewCall);
    assert.equal(addSubviewCall.target, contentViewPtr);
    assert.deepEqual(addSubviewCall.args, [objc.GLASS_VIEW, -1, 0n]);

    // Four Auto Layout constraints activated.
    const activeConstraints = objc.calls.filter((call) => call.selector === "setActive:");
    assert.equal(activeConstraints.length, 4);
    assert.isTrue(activeConstraints.every((call) => call.args[0] === true));

    // Switching to vibrancy detaches NSGlassEffectView (removeFromSuperview + release) and enables vibrancy.
    const vibrancyActive = await applyMacWindowMaterial(window, "vibrancy", true, objc.loadKoffi);
    assert.equal(vibrancyActive, "vibrancy");
    assert.isTrue(
      objc.calls.some(
        (call) => call.target === objc.GLASS_VIEW && call.selector === "removeFromSuperview",
      ),
    );
    assert.isTrue(
      objc.calls.some((call) => call.target === objc.GLASS_VIEW && call.selector === "release"),
    );
    assert.equal(setVibrancy.mock.calls.at(-1)?.[0], "under-window");

    // Re-attaching and switching to none detaches and restores [nsWindow setOpaque:YES].
    assert.equal(
      await applyMacWindowMaterial(window, "liquid-glass", false, objc.loadKoffi),
      "liquid-glass",
    );
    assert.equal(await applyMacWindowMaterial(window, "none", false, objc.loadKoffi), "none");
    assert.isTrue(
      objc.calls.some(
        (call) =>
          call.target === objc.NS_WINDOW && call.selector === "setOpaque:" && call.args[0] === true,
      ),
    );
    assert.equal(setVibrancy.mock.calls.at(-1)?.[0], null);
    assert.equal(setBackgroundColor.mock.calls.at(-1)?.[0], "#ffffff");
  });

  it("releases attached NSGlassEffectView when the window closes", async () => {
    const objc = makeFakeObjcKoffi();
    const { window, onceListeners } = makeFakeMacWindow();

    assert.equal(
      await applyMacWindowMaterial(window, "liquid-glass", true, objc.loadKoffi),
      "liquid-glass",
    );
    const closedHandler = onceListeners.get("closed");
    assert.isDefined(closedHandler);
    closedHandler();

    assert.isTrue(
      objc.calls.some((call) => call.target === objc.GLASS_VIEW && call.selector === "release"),
    );
  });

  it("falls back to under-window vibrancy when NSGlassEffectView attachment fails at runtime", async () => {
    const objc = makeFakeObjcKoffi({
      unsupportedSelectors: new Set(["addSubview:positioned:relativeTo:"]),
    });
    const { window, setVibrancy, setBackgroundColor } = makeFakeMacWindow();

    const active = await applyMacWindowMaterial(window, "liquid-glass", true, objc.loadKoffi);
    assert.equal(active, "vibrancy");
    assert.equal(setBackgroundColor.mock.calls.at(-1)?.[0], "#00000000");
    assert.equal(setVibrancy.mock.calls.at(-1)?.[0], "under-window");
    // Unattached glassView was released instead of leaked.
    assert.isTrue(
      objc.calls.some((call) => call.target === objc.GLASS_VIEW && call.selector === "release"),
    );
  });

  it("does not message a window closed while loading libobjc and deduplicates concurrent attachments", async () => {
    const objc = makeFakeObjcKoffi();
    let releaseKoffi!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseKoffi = resolve;
    });
    const gatedLoader = async () => {
      await gate;
      return objc.loadKoffi();
    };

    // 1. Window closes while libobjc is loading: zero ObjC calls and no stale handle read.
    let destroyed = false;
    const handle = Buffer.alloc(8);
    handle.writeBigUInt64LE(0xaaaa0000n, 0);
    const getNativeWindowHandle = vi.fn(() => handle);
    const closingWindow: MacMaterialWindow = {
      isDestroyed: () => destroyed,
      setBackgroundColor: vi.fn(),
      setVibrancy: vi.fn(),
      getNativeWindowHandle,
    };
    const pendingClose = applyMacWindowMaterial(closingWindow, "liquid-glass", true, gatedLoader);
    destroyed = true;

    // 2. Two concurrent liquid-glass calls on a live window attach only once.
    const { window: liveWindow, onceListeners } = makeFakeMacWindow();
    const pendingA = applyMacWindowMaterial(liveWindow, "liquid-glass", true, gatedLoader);
    const pendingB = applyMacWindowMaterial(liveWindow, "liquid-glass", true, gatedLoader);

    // 3. A liquid-glass call superseded by none before libobjc loads must not attach.
    const { window: cancelledWindow } = makeFakeMacWindow();
    const pendingCancelled = applyMacWindowMaterial(
      cancelledWindow,
      "liquid-glass",
      true,
      gatedLoader,
    );
    assert.equal(
      await applyMacWindowMaterial(cancelledWindow, "none", false, objc.loadKoffi),
      "none",
    );

    releaseKoffi();
    await Promise.all([pendingClose, pendingA, pendingB, pendingCancelled]);

    assert.equal(getNativeWindowHandle.mock.calls.length, 0);
    const addSubviewCalls = objc.calls.filter(
      (call) => call.selector === "addSubview:positioned:relativeTo:",
    );
    assert.equal(addSubviewCalls.length, 1);

    // Closing the live window releases the single attached glass view once.
    onceListeners.get("closed")?.();
    const releaseCalls = objc.calls.filter((call) => call.selector === "release");
    assert.equal(releaseCalls.length, 1);
  });
});
