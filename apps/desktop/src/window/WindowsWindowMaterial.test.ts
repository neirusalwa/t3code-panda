import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import {
  applyWindowsWindowMaterial,
  DWMSBT_MAINWINDOW,
  DWMSBT_NONE,
  DWMSBT_TABBEDWINDOW,
  DWMSBT_TRANSIENTWINDOW,
  DWMWA_SYSTEMBACKDROP_TYPE,
  DWMWA_USE_IMMERSIVE_DARK_MODE,
  readWindowsTransparencyEnabled,
  recordInitialWindowsMaterial,
  type WindowsMaterialKoffi,
  type WindowsMaterialWindow,
} from "./WindowsWindowMaterial.ts";

function makeFakeKoffi(options: {
  readonly regResult?: { readonly status: number; readonly value?: number };
  readonly dwmSetCalls?: Array<{
    readonly hwnd: bigint;
    readonly attribute: number;
    readonly value: number;
    readonly size: number;
  }>;
  readonly extendCalls?: Array<{
    readonly hwnd: bigint;
    readonly margins: readonly [number, number, number, number];
  }>;
  readonly throwOnLoad?: string;
}): () => Promise<WindowsMaterialKoffi> {
  return async () =>
    ({
      load: (library: string) => {
        if (options.throwOnLoad === library) {
          throw new Error(`Cannot load ${library}`);
        }
        if (library === "advapi32.dll") {
          return {
            func: (_cc: string, name: string) => {
              if (name !== "RegGetValueW") throw new Error(`Unexpected advapi32 call: ${name}`);
              return (
                _hkey: number,
                subKey: string,
                valueName: string,
                _flags: number,
                _typeOut: null,
                dataOut: Buffer,
                sizeInOut: Buffer,
              ) => {
                assert.equal(
                  subKey,
                  "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
                );
                assert.equal(valueName, "EnableTransparency");
                const result = options.regResult ?? { status: 2 };
                if (result.status === 0 && result.value !== undefined) {
                  dataOut.writeUInt32LE(result.value, 0);
                  sizeInOut.writeUInt32LE(4, 0);
                }
                return result.status;
              };
            },
          };
        }
        if (library === "dwmapi.dll") {
          return {
            func: (_cc: string, name: string) => {
              if (name === "DwmSetWindowAttribute") {
                return (hwnd: bigint, attribute: number, valueBuffer: Buffer, size: number) => {
                  options.dwmSetCalls?.push({
                    hwnd,
                    attribute,
                    value: valueBuffer.readInt32LE(0),
                    size,
                  });
                  return 0;
                };
              }
              if (name === "DwmExtendFrameIntoClientArea") {
                return (hwnd: bigint, marginsBuffer: Buffer) => {
                  options.extendCalls?.push({
                    hwnd,
                    margins: [
                      marginsBuffer.readInt32LE(0),
                      marginsBuffer.readInt32LE(4),
                      marginsBuffer.readInt32LE(8),
                      marginsBuffer.readInt32LE(12),
                    ],
                  });
                  return 0;
                };
              }
              throw new Error(`Unexpected dwmapi call: ${name}`);
            },
          };
        }
        throw new Error(`Unexpected library: ${library}`);
      },
    }) as unknown as WindowsMaterialKoffi;
}

function makeFakeWindow(hwnd = 0x12345678n) {
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(hwnd, 0);
  const setBackgroundColor = vi.fn();
  const setBackgroundMaterial = vi.fn();
  const window: WindowsMaterialWindow = {
    isDestroyed: () => false,
    setBackgroundColor,
    setBackgroundMaterial,
    getNativeWindowHandle: () => handle,
  };
  return { window, setBackgroundColor, setBackgroundMaterial };
}

describe("WindowsWindowMaterial", () => {
  it("reads EnableTransparency DWORD from HKCU and fails open when missing or unavailable", async () => {
    assert.isFalse(
      await readWindowsTransparencyEnabled(makeFakeKoffi({ regResult: { status: 0, value: 0 } })),
    );
    assert.isTrue(
      await readWindowsTransparencyEnabled(makeFakeKoffi({ regResult: { status: 0, value: 1 } })),
    );
    assert.isTrue(
      await readWindowsTransparencyEnabled(makeFakeKoffi({ regResult: { status: 2 } })),
    );
    assert.isTrue(
      await readWindowsTransparencyEnabled(makeFakeKoffi({ throwOnLoad: "advapi32.dll" })),
    );
    assert.isTrue(
      await readWindowsTransparencyEnabled(() => Promise.reject(new Error("koffi missing"))),
    );
  });

  it("applies Electron backgroundMaterial and DWM attributes with sheet-of-glass margins", async () => {
    const cases = [
      { material: "mica" as const, expectedBackdrop: DWMSBT_MAINWINDOW },
      { material: "acrylic" as const, expectedBackdrop: DWMSBT_TRANSIENTWINDOW },
      { material: "tabbed" as const, expectedBackdrop: DWMSBT_TABBEDWINDOW },
    ];

    for (const { material, expectedBackdrop } of cases) {
      const dwmSetCalls: Array<{
        readonly hwnd: bigint;
        readonly attribute: number;
        readonly value: number;
        readonly size: number;
      }> = [];
      const extendCalls: Array<{
        readonly hwnd: bigint;
        readonly margins: readonly [number, number, number, number];
      }> = [];
      const { window, setBackgroundColor, setBackgroundMaterial } = makeFakeWindow(0xbeefn);

      await applyWindowsWindowMaterial(
        window,
        material,
        true,
        makeFakeKoffi({ dwmSetCalls, extendCalls }),
      );

      assert.deepEqual(setBackgroundColor.mock.calls, [["#00000000"]]);
      assert.deepEqual(setBackgroundMaterial.mock.calls, [[material]]);
      assert.deepEqual(dwmSetCalls, [
        { hwnd: 0xbeefn, attribute: DWMWA_USE_IMMERSIVE_DARK_MODE, value: 1, size: 4 },
        { hwnd: 0xbeefn, attribute: DWMWA_SYSTEMBACKDROP_TYPE, value: expectedBackdrop, size: 4 },
      ]);
      assert.deepEqual(extendCalls, [{ hwnd: 0xbeefn, margins: [-1, -1, -1, -1] }]);
    }
  });

  it("clears backdrop and skips frame extension when material is none", async () => {
    const dwmSetCalls: Array<{
      readonly hwnd: bigint;
      readonly attribute: number;
      readonly value: number;
      readonly size: number;
    }> = [];
    const extendCalls: Array<{
      readonly hwnd: bigint;
      readonly margins: readonly [number, number, number, number];
    }> = [];
    const { window, setBackgroundColor, setBackgroundMaterial } = makeFakeWindow(0x42n);

    await applyWindowsWindowMaterial(
      window,
      "none",
      false,
      makeFakeKoffi({ dwmSetCalls, extendCalls }),
    );

    assert.deepEqual(setBackgroundColor.mock.calls, [["#ffffff"]]);
    assert.deepEqual(setBackgroundMaterial.mock.calls, [["none"]]);
    assert.deepEqual(dwmSetCalls, [
      { hwnd: 0x42n, attribute: DWMWA_USE_IMMERSIVE_DARK_MODE, value: 0, size: 4 },
      { hwnd: 0x42n, attribute: DWMWA_SYSTEMBACKDROP_TYPE, value: DWMSBT_NONE, size: 4 },
    ]);
    assert.deepEqual(extendCalls, []);
  });

  it("never throws when dwmapi FFI loading fails", async () => {
    const { window, setBackgroundColor, setBackgroundMaterial } = makeFakeWindow();

    await applyWindowsWindowMaterial(
      window,
      "mica",
      true,
      makeFakeKoffi({ throwOnLoad: "dwmapi.dll" }),
    );

    assert.deepEqual(setBackgroundColor.mock.calls, [["#00000000"]]);
    assert.deepEqual(setBackgroundMaterial.mock.calls, [["mica"]]);
  });

  it("skips redundant FFI work for unchanged state unless forced, and resets margins when leaving a material", async () => {
    const dwmSetCalls: Array<{
      readonly hwnd: bigint;
      readonly attribute: number;
      readonly value: number;
      readonly size: number;
    }> = [];
    const extendCalls: Array<{
      readonly hwnd: bigint;
      readonly margins: readonly [number, number, number, number];
    }> = [];
    const koffiLoader = makeFakeKoffi({ dwmSetCalls, extendCalls });
    const { window, setBackgroundColor, setBackgroundMaterial } = makeFakeWindow(0x99n);

    recordInitialWindowsMaterial(window, "mica", true);
    await applyWindowsWindowMaterial(window, "mica", true, koffiLoader);
    assert.equal(setBackgroundColor.mock.calls.length, 0);
    assert.equal(setBackgroundMaterial.mock.calls.length, 0);
    assert.equal(dwmSetCalls.length, 0);

    // Forced restore re-applies DWM attributes and sheet-of-glass margins.
    await applyWindowsWindowMaterial(window, "mica", true, koffiLoader, { force: true });
    assert.equal(setBackgroundMaterial.mock.calls.length, 1);
    assert.deepEqual(extendCalls, [{ hwnd: 0x99n, margins: [-1, -1, -1, -1] }]);

    // Switching back to none resets client margins to release the DWM composition surface.
    await applyWindowsWindowMaterial(window, "none", false, koffiLoader);
    assert.deepEqual(extendCalls, [
      { hwnd: 0x99n, margins: [-1, -1, -1, -1] },
      { hwnd: 0x99n, margins: [0, 0, 0, 0] },
    ]);
  });
});
