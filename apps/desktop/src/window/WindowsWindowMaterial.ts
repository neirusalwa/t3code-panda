import type { DesktopWindowMaterial } from "@t3tools/contracts/ipc";
import type * as Electron from "electron";

export type WindowsMaterialKoffi = Pick<typeof import("koffi"), "load">;
export type WindowsMaterialKoffiLoader = () => Promise<WindowsMaterialKoffi>;

const HKEY_CURRENT_USER = -0x7fffffff;
const PERSONALIZE_SUBKEY = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize";
const ENABLE_TRANSPARENCY_VALUE = "EnableTransparency";
const RRF_RT_REG_DWORD = 0x00000010;
const ERROR_SUCCESS = 0;

export const DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
export const DWMWA_SYSTEMBACKDROP_TYPE = 38;

export const DWMSBT_NONE = 1;
export const DWMSBT_MAINWINDOW = 2;
export const DWMSBT_TRANSIENTWINDOW = 3;
export const DWMSBT_TABBEDWINDOW = 4;

interface Advapi32Bindings {
  readonly regGetValueW: (
    hkey: number,
    subKey: string,
    value: string,
    flags: number,
    typeOut: null,
    dataOut: Buffer,
    sizeInOut: Buffer,
  ) => number;
}

interface DwmapiBindings {
  readonly dwmSetWindowAttribute: (
    hwnd: bigint,
    attribute: number,
    valueBuffer: Buffer,
    valueSize: number,
  ) => number;
  readonly dwmExtendFrameIntoClientArea: (hwnd: bigint, marginsBuffer: Buffer) => number;
}

let cachedDefaultKoffi: Promise<WindowsMaterialKoffi> | undefined;
let cachedDefaultAdvapi32: Promise<Advapi32Bindings> | undefined;
let cachedDefaultDwmapi: Promise<DwmapiBindings> | undefined;

function loadDefaultKoffi(): Promise<WindowsMaterialKoffi> {
  cachedDefaultKoffi ??= import("koffi").catch((error: unknown) => {
    cachedDefaultKoffi = undefined;
    throw error;
  });
  return cachedDefaultKoffi;
}

function bindAdvapi32(koffi: WindowsMaterialKoffi): Advapi32Bindings {
  const advapi32 = koffi.load("advapi32.dll");
  const regGetValueW = advapi32.func("__stdcall", "RegGetValueW", "int32", [
    "intptr_t",
    "str16",
    "str16",
    "uint32",
    "void *",
    "void *",
    "void *",
  ]);
  return { regGetValueW };
}

function bindDwmapi(koffi: WindowsMaterialKoffi): DwmapiBindings {
  const dwmapi = koffi.load("dwmapi.dll");
  const dwmSetWindowAttribute = dwmapi.func("__stdcall", "DwmSetWindowAttribute", "int32", [
    "uintptr_t",
    "uint32",
    "void *",
    "uint32",
  ]);
  const dwmExtendFrameIntoClientArea = dwmapi.func(
    "__stdcall",
    "DwmExtendFrameIntoClientArea",
    "int32",
    ["uintptr_t", "void *"],
  );
  return { dwmSetWindowAttribute, dwmExtendFrameIntoClientArea };
}

async function getAdvapi32(loadKoffi?: WindowsMaterialKoffiLoader): Promise<Advapi32Bindings> {
  if (loadKoffi !== undefined) {
    return bindAdvapi32(await loadKoffi());
  }
  cachedDefaultAdvapi32 ??= loadDefaultKoffi()
    .then(bindAdvapi32)
    .catch((error: unknown) => {
      cachedDefaultAdvapi32 = undefined;
      throw error;
    });
  return cachedDefaultAdvapi32;
}

async function getDwmapi(loadKoffi?: WindowsMaterialKoffiLoader): Promise<DwmapiBindings> {
  if (loadKoffi !== undefined) {
    return bindDwmapi(await loadKoffi());
  }
  cachedDefaultDwmapi ??= loadDefaultKoffi()
    .then(bindDwmapi)
    .catch((error: unknown) => {
      cachedDefaultDwmapi = undefined;
      throw error;
    });
  return cachedDefaultDwmapi;
}

function readWindowsHandle(
  window: Pick<Electron.BrowserWindow, "getNativeWindowHandle">,
): bigint | null {
  if (typeof window.getNativeWindowHandle !== "function") return null;
  const handle = window.getNativeWindowHandle();
  if (!Buffer.isBuffer(handle)) return null;
  if (handle.length === 8) {
    const hwnd = handle.readBigUInt64LE(0);
    return hwnd === 0n ? null : hwnd;
  }
  if (handle.length === 4) {
    const hwnd = BigInt(handle.readUInt32LE(0));
    return hwnd === 0n ? null : hwnd;
  }
  return null;
}

function backdropTypeForMaterial(material: "none" | "mica" | "tabbed" | "acrylic"): number {
  switch (material) {
    case "mica":
      return DWMSBT_MAINWINDOW;
    case "acrylic":
      return DWMSBT_TRANSIENTWINDOW;
    case "tabbed":
      return DWMSBT_TABBEDWINDOW;
    case "none":
      return DWMSBT_NONE;
  }
}

export async function readWindowsTransparencyEnabled(
  loadKoffi?: WindowsMaterialKoffiLoader,
): Promise<boolean> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Native Win32 DLL loading is gated to win32 unless a test loader is injected.
  if (loadKoffi === undefined && process.platform !== "win32") {
    return true;
  }

  try {
    const { regGetValueW } = await getAdvapi32(loadKoffi);
    const data = Buffer.alloc(4);
    const size = Buffer.alloc(4);
    size.writeUInt32LE(4, 0);
    const status = regGetValueW(
      HKEY_CURRENT_USER,
      PERSONALIZE_SUBKEY,
      ENABLE_TRANSPARENCY_VALUE,
      RRF_RT_REG_DWORD,
      null,
      data,
      size,
    );
    if (status !== ERROR_SUCCESS || size.readUInt32LE(0) < 4) {
      return true;
    }
    return data.readUInt32LE(0) !== 0;
  } catch {
    return true;
  }
}

export type WindowsMaterialWindow = Pick<
  Electron.BrowserWindow,
  "isDestroyed" | "setBackgroundColor"
> &
  Partial<Pick<Electron.BrowserWindow, "setBackgroundMaterial" | "getNativeWindowHandle">>;

export async function applyWindowsWindowMaterial(
  window: WindowsMaterialWindow,
  active: DesktopWindowMaterial,
  shouldUseDarkColors: boolean,
  loadKoffi?: WindowsMaterialKoffiLoader,
): Promise<void> {
  if (window.isDestroyed()) return;

  const solidBackground = shouldUseDarkColors ? "#000000" : "#ffffff";
  const electronMaterial =
    active === "mica" || active === "tabbed" || active === "acrylic" ? active : "none";

  window.setBackgroundColor(electronMaterial !== "none" ? "#00000000" : solidBackground);
  if (typeof window.setBackgroundMaterial === "function") {
    window.setBackgroundMaterial(electronMaterial);
  }

  // oxlint-disable-next-line t3code/no-global-process-runtime -- Native Win32 DLL loading is gated to win32 unless a test loader is injected.
  if (loadKoffi === undefined && process.platform !== "win32") {
    return;
  }

  const hwnd = readWindowsHandle(window as Pick<Electron.BrowserWindow, "getNativeWindowHandle">);
  if (hwnd === null) return;

  try {
    const { dwmSetWindowAttribute, dwmExtendFrameIntoClientArea } = await getDwmapi(loadKoffi);

    const darkModeBuffer = Buffer.alloc(4);
    darkModeBuffer.writeInt32LE(shouldUseDarkColors ? 1 : 0, 0);
    dwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, darkModeBuffer, 4);

    const backdropBuffer = Buffer.alloc(4);
    backdropBuffer.writeInt32LE(backdropTypeForMaterial(electronMaterial), 0);
    dwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, backdropBuffer, 4);

    if (electronMaterial !== "none") {
      // Sheet-of-glass MARGINS {-1, -1, -1, -1} prevents an opaque client area after runtime toggles or restore.
      const margins = Buffer.alloc(16);
      margins.writeInt32LE(-1, 0);
      margins.writeInt32LE(-1, 4);
      margins.writeInt32LE(-1, 8);
      margins.writeInt32LE(-1, 12);
      dwmExtendFrameIntoClientArea(hwnd, margins);
    }
  } catch {
    // Missing DLLs or mocked handles fall back to Electron's built-in backgroundMaterial.
  }
}
