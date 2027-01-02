import { assert, describe, it } from "@effect/vitest";

import {
  parseDarwinMajorVersion,
  parseWindowsBuildNumber,
  resolveWindowMaterialState,
  windowMaterialConstructorOptions,
  windowTitleBarColor,
} from "./WindowMaterial.ts";

describe("WindowMaterial", () => {
  it("parses Windows build numbers across Windows 10, Windows 11, and future majors", () => {
    assert.equal(parseWindowsBuildNumber("10.0.26300"), 26300);
    assert.equal(parseWindowsBuildNumber("10.0.22621"), 22621);
    assert.equal(parseWindowsBuildNumber("10.0.19045"), 19045);
    assert.equal(parseWindowsBuildNumber("11.0.28000"), 28000);
    assert.equal(parseWindowsBuildNumber("11.0"), Infinity);
    assert.isNull(parseWindowsBuildNumber("6.3.9600"));
    assert.isNull(parseWindowsBuildNumber("not-a-version"));
  });

  it("parses Darwin major versions", () => {
    assert.equal(parseDarwinMajorVersion("25.0.0"), 25);
    assert.equal(parseDarwinMajorVersion("24.3.1"), 24);
    assert.equal(parseDarwinMajorVersion("25"), 25);
    assert.isNull(parseDarwinMajorVersion(""));
    assert.isNull(parseDarwinMajorVersion("abc"));
  });

  it("resolves Windows 11 22H2+ material states and accessibility overrides", () => {
    assert.deepEqual(
      resolveWindowMaterialState({
        preference: "auto",
        platform: "win32",
        osRelease: "10.0.26300",
        reducedTransparency: false,
        highContrast: false,
        windowsTransparencyEnabled: true,
      }),
      {
        preference: "auto",
        active: "mica",
        supported: ["auto", "mica", "tabbed", "acrylic", "none"],
      },
    );

    assert.equal(
      resolveWindowMaterialState({
        preference: "tabbed",
        platform: "win32",
        osRelease: "10.0.22621",
        reducedTransparency: false,
        highContrast: false,
        windowsTransparencyEnabled: true,
      }).active,
      "tabbed",
    );

    assert.equal(
      resolveWindowMaterialState({
        preference: "acrylic",
        platform: "win32",
        osRelease: "10.0.22621",
        reducedTransparency: false,
        highContrast: false,
        windowsTransparencyEnabled: true,
      }).active,
      "acrylic",
    );

    // macOS-only preferences fall back to Mica on Windows 11.
    assert.equal(
      resolveWindowMaterialState({
        preference: "liquid-glass",
        platform: "win32",
        osRelease: "10.0.26300",
        reducedTransparency: false,
        highContrast: false,
        windowsTransparencyEnabled: true,
      }).active,
      "mica",
    );

    // Accessibility / Windows transparency toggle forces active = "none".
    assert.equal(
      resolveWindowMaterialState({
        preference: "mica",
        platform: "win32",
        osRelease: "10.0.26300",
        reducedTransparency: true,
        highContrast: false,
        windowsTransparencyEnabled: true,
      }).active,
      "none",
    );
    assert.equal(
      resolveWindowMaterialState({
        preference: "mica",
        platform: "win32",
        osRelease: "10.0.26300",
        reducedTransparency: false,
        highContrast: true,
        windowsTransparencyEnabled: true,
      }).active,
      "none",
    );
    assert.equal(
      resolveWindowMaterialState({
        preference: "mica",
        platform: "win32",
        osRelease: "10.0.26300",
        reducedTransparency: false,
        highContrast: false,
        windowsTransparencyEnabled: false,
      }).active,
      "none",
    );
  });

  it("marks Windows 10, Windows 11 21H2, and Linux as unsupported", () => {
    assert.deepEqual(
      resolveWindowMaterialState({
        preference: "auto",
        platform: "win32",
        osRelease: "10.0.19045",
        reducedTransparency: false,
        highContrast: false,
      }),
      { preference: "auto", active: "none", supported: ["none"] },
    );
    assert.deepEqual(
      resolveWindowMaterialState({
        preference: "mica",
        platform: "win32",
        osRelease: "10.0.22000",
        reducedTransparency: false,
        highContrast: false,
      }),
      { preference: "mica", active: "none", supported: ["none"] },
    );
    assert.deepEqual(
      resolveWindowMaterialState({
        preference: "auto",
        platform: "linux",
        osRelease: "6.8.0",
        reducedTransparency: false,
        highContrast: false,
      }),
      { preference: "auto", active: "none", supported: ["none"] },
    );
  });

  it("resolves macOS vibrancy and Tahoe Liquid Glass states", () => {
    assert.deepEqual(
      resolveWindowMaterialState({
        preference: "auto",
        platform: "darwin",
        osRelease: "24.3.0",
        reducedTransparency: false,
        highContrast: false,
        macLiquidGlassAvailable: false,
      }),
      {
        preference: "auto",
        active: "vibrancy",
        supported: ["auto", "vibrancy", "none"],
      },
    );

    assert.equal(
      resolveWindowMaterialState({
        preference: "liquid-glass",
        platform: "darwin",
        osRelease: "24.3.0",
        reducedTransparency: false,
        highContrast: false,
        macLiquidGlassAvailable: false,
      }).active,
      "vibrancy",
    );

    assert.deepEqual(
      resolveWindowMaterialState({
        preference: "auto",
        platform: "darwin",
        osRelease: "25.0.0",
        reducedTransparency: false,
        highContrast: false,
        macLiquidGlassAvailable: true,
      }),
      {
        preference: "auto",
        active: "liquid-glass",
        supported: ["auto", "liquid-glass", "vibrancy", "none"],
      },
    );

    // Windows-only preferences map to auto on macOS.
    assert.equal(
      resolveWindowMaterialState({
        preference: "mica",
        platform: "darwin",
        osRelease: "25.0.0",
        reducedTransparency: false,
        highContrast: false,
        macLiquidGlassAvailable: true,
      }).active,
      "liquid-glass",
    );

    assert.equal(
      resolveWindowMaterialState({
        preference: "vibrancy",
        platform: "darwin",
        osRelease: "25.0.0",
        reducedTransparency: true,
        highContrast: false,
        macLiquidGlassAvailable: true,
      }).active,
      "none",
    );
  });

  it("builds BrowserWindow constructor options without setting transparent", () => {
    assert.deepEqual(windowMaterialConstructorOptions("none", true, "win32"), {
      backgroundColor: "#000000",
    });
    assert.deepEqual(windowMaterialConstructorOptions("none", false, "darwin"), {
      backgroundColor: "#ffffff",
    });

    const winMica = windowMaterialConstructorOptions("mica", true, "win32");
    assert.deepEqual(winMica, {
      backgroundColor: "#00000000",
      backgroundMaterial: "mica",
    });
    assert.isFalse("transparent" in winMica);

    const macVibrancy = windowMaterialConstructorOptions("vibrancy", false, "darwin");
    assert.deepEqual(macVibrancy, {
      backgroundColor: "#00000000",
      vibrancy: "under-window",
      visualEffectState: "followWindow",
    });
    assert.isFalse("transparent" in macVibrancy);

    const macGlass = windowMaterialConstructorOptions("liquid-glass", true, "darwin");
    assert.deepEqual(macGlass, {
      backgroundColor: "#00000000",
    });
    assert.isUndefined(macGlass.vibrancy);
    assert.isFalse("transparent" in macGlass);
  });

  it("selects transparent titlebar overlay only on win32 with active material", () => {
    assert.equal(windowTitleBarColor("mica", "win32"), "#00000000");
    assert.equal(windowTitleBarColor("none", "win32"), "#01000000");
    assert.equal(windowTitleBarColor("none", "linux"), "#01000000");
    assert.equal(windowTitleBarColor("vibrancy", "darwin"), "#01000000");
  });
});
