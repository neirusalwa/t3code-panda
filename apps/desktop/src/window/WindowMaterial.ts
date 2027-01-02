import type { DesktopWindowMaterial, DesktopWindowMaterialState } from "@t3tools/contracts/ipc";
import type * as Electron from "electron";

// Windows 11 22H2 introduced DWMWA_SYSTEMBACKDROP_TYPE (Mica, Mica Alt / tabbed, Acrylic).
export const WINDOWS_11_22H2_BUILD = 22621;
// macOS 26 Tahoe (Darwin 25) introduced AppKit's NSGlassEffectView.
export const MACOS_TAHOE_DARWIN_MAJOR = 25;

const WINDOWS_SUPPORTED_MATERIALS: readonly DesktopWindowMaterial[] = [
  "auto",
  "mica",
  "tabbed",
  "acrylic",
  "none",
];
const MACOS_VIBRANCY_SUPPORTED_MATERIALS: readonly DesktopWindowMaterial[] = [
  "auto",
  "vibrancy",
  "none",
];
const MACOS_LIQUID_GLASS_SUPPORTED_MATERIALS: readonly DesktopWindowMaterial[] = [
  "auto",
  "liquid-glass",
  "vibrancy",
  "none",
];
const UNSUPPORTED_MATERIALS: readonly DesktopWindowMaterial[] = ["none"];

export interface ResolveWindowMaterialStateInput {
  readonly preference: DesktopWindowMaterial;
  readonly platform: NodeJS.Platform;
  readonly osRelease: string;
  readonly reducedTransparency: boolean;
  readonly highContrast: boolean;
  readonly windowsTransparencyEnabled?: boolean;
  readonly macLiquidGlassAvailable?: boolean;
}

export type WindowMaterialConstructorOptions = Pick<
  Electron.BrowserWindowConstructorOptions,
  "backgroundColor" | "backgroundMaterial" | "vibrancy" | "visualEffectState"
>;

export function parseWindowsBuildNumber(release: string): number | null {
  const match = /^(\d+)(?:\.(\d+)(?:\.(\d+))?)?/.exec(release.trim());
  if (!match) return null;
  const major = Number(match[1]);
  if (!Number.isSafeInteger(major)) return null;
  const build = match[3] !== undefined ? Number(match[3]) : null;
  if (major >= 11) {
    return build !== null && Number.isSafeInteger(build) ? build : Infinity;
  }
  if (major !== 10 || build === null || !Number.isSafeInteger(build)) {
    return null;
  }
  return build;
}

export function parseDarwinMajorVersion(release: string): number | null {
  const match = /^(\d+)(?:\.|$)/.exec(release.trim());
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isSafeInteger(major) ? major : null;
}

export function resolveWindowMaterialState(
  input: ResolveWindowMaterialStateInput,
): DesktopWindowMaterialState {
  if (input.platform === "win32") {
    const build = parseWindowsBuildNumber(input.osRelease);
    if (build !== null && build >= WINDOWS_11_22H2_BUILD) {
      if (
        input.reducedTransparency ||
        input.highContrast ||
        input.windowsTransparencyEnabled === false
      ) {
        return {
          preference: input.preference,
          active: "none",
          supported: [...WINDOWS_SUPPORTED_MATERIALS],
        };
      }
      const active: DesktopWindowMaterial =
        input.preference === "mica" ||
        input.preference === "tabbed" ||
        input.preference === "acrylic" ||
        input.preference === "none"
          ? input.preference
          : "mica";
      return {
        preference: input.preference,
        active,
        supported: [...WINDOWS_SUPPORTED_MATERIALS],
      };
    }
    return {
      preference: input.preference,
      active: "none",
      supported: [...UNSUPPORTED_MATERIALS],
    };
  }

  if (input.platform === "darwin") {
    const liquidGlassAvailable = input.macLiquidGlassAvailable === true;
    const supported = liquidGlassAvailable
      ? [...MACOS_LIQUID_GLASS_SUPPORTED_MATERIALS]
      : [...MACOS_VIBRANCY_SUPPORTED_MATERIALS];
    if (input.reducedTransparency || input.highContrast) {
      return {
        preference: input.preference,
        active: "none",
        supported,
      };
    }
    const autoActive: DesktopWindowMaterial = liquidGlassAvailable ? "liquid-glass" : "vibrancy";
    let active: DesktopWindowMaterial;
    switch (input.preference) {
      case "liquid-glass":
        active = liquidGlassAvailable ? "liquid-glass" : "vibrancy";
        break;
      case "vibrancy":
        active = "vibrancy";
        break;
      case "none":
        active = "none";
        break;
      case "auto":
      case "mica":
      case "tabbed":
      case "acrylic":
        active = autoActive;
        break;
    }
    return {
      preference: input.preference,
      active,
      supported,
    };
  }

  return {
    preference: input.preference,
    active: "none",
    supported: [...UNSUPPORTED_MATERIALS],
  };
}

export function windowMaterialConstructorOptions(
  active: DesktopWindowMaterial,
  shouldUseDarkColors: boolean,
  platform: NodeJS.Platform,
): WindowMaterialConstructorOptions {
  const solidBackground = shouldUseDarkColors ? "#000000" : "#ffffff";
  if (active === "none") {
    return { backgroundColor: solidBackground };
  }

  if (platform === "win32") {
    if (active === "mica" || active === "tabbed" || active === "acrylic") {
      return {
        backgroundColor: "#00000000",
        backgroundMaterial: active,
      };
    }
    return { backgroundColor: solidBackground };
  }

  if (platform === "darwin") {
    if (active === "vibrancy") {
      return {
        backgroundColor: "#00000000",
        vibrancy: "under-window",
        visualEffectState: "followWindow",
      };
    }
    if (active === "liquid-glass") {
      // Omit vibrancy so AppKit does not double-composite NSVisualEffectView + NSGlassEffectView.
      return {
        backgroundColor: "#00000000",
      };
    }
    return { backgroundColor: solidBackground };
  }

  return { backgroundColor: solidBackground };
}

export function windowTitleBarColor(
  active: DesktopWindowMaterial,
  platform: NodeJS.Platform,
): string {
  // #00000000 lets Windows DWM backdrop extend behind caption buttons, while Linux needs #01000000.
  return platform === "win32" && active !== "none" ? "#00000000" : "#01000000";
}

export function windowMaterialStatesEqual(
  left: DesktopWindowMaterialState,
  right: DesktopWindowMaterialState,
): boolean {
  return (
    left.preference === right.preference &&
    left.active === right.active &&
    left.supported.length === right.supported.length &&
    left.supported.every((value, index) => value === right.supported[index])
  );
}
