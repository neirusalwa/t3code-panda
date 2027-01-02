import type {
  DesktopBridge,
  DesktopWindowMaterial,
  DesktopWindowMaterialState,
} from "@t3tools/contracts/ipc";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

type FakeElement = {
  dataset: Record<string, string | undefined>;
  classList: {
    add: (name: string) => void;
    remove: (name: string) => void;
    toggle: (name: string, force?: boolean) => boolean;
  };
  style: {
    backgroundColor: string;
    setProperty: (name: string, value: string) => void;
    removeProperty: (name: string) => void;
  };
};

function makeFakeElement(nativeMaterial?: string): FakeElement {
  return {
    dataset: nativeMaterial !== undefined ? { nativeMaterial } : {},
    classList: {
      add: () => {},
      remove: () => {},
      toggle: () => false,
    },
    style: {
      backgroundColor: "",
      setProperty: () => {},
      removeProperty: () => {},
    },
  };
}

function setupDom(options: {
  nativeMaterial?: string;
  bodyComputedBackground?: string;
  insetComputedBackground?: string;
  includeInset?: boolean;
}) {
  const documentElement = makeFakeElement(options.nativeMaterial);
  const body = makeFakeElement();
  const inset = makeFakeElement();
  const meta = {
    content: "",
    setAttribute(_name: string, value: string) {
      this.content = value;
    },
  };

  vi.stubGlobal("document", {
    documentElement,
    body,
    head: { append: vi.fn() },
    addEventListener: () => {},
    removeEventListener: () => {},
    createElement: () => meta,
    querySelector: (selector: string) => {
      if (options.includeInset !== false && selector === "main[data-slot='sidebar-inset']") {
        return inset;
      }
      return null;
    },
    querySelectorAll: (selector: string) => (selector === 'meta[name="theme-color"]' ? [meta] : []),
  });

  vi.stubGlobal("getComputedStyle", (element: FakeElement) => {
    if (element === documentElement) {
      return {
        backgroundColor: documentElement.style.backgroundColor || "transparent",
        getPropertyValue: () => "",
      };
    }
    if (element === inset) {
      return {
        backgroundColor: options.insetComputedBackground ?? "rgb(10, 10, 10)",
        getPropertyValue: () => "",
      };
    }
    return {
      backgroundColor:
        body.style.backgroundColor || options.bodyComputedBackground || "rgb(0, 0, 0)",
      getPropertyValue: () => "",
    };
  });

  return { documentElement, body, inset, meta };
}

function stubBrowserWindow(
  options: {
    prefersDark?: boolean;
    desktopBridge?: Partial<DesktopBridge>;
  } = {},
) {
  vi.stubGlobal("window", {
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    },
    localStorage: { getItem: () => null },
    matchMedia: () => ({
      matches: options.prefersDark ?? true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    ...(options.desktopBridge
      ? {
          desktopBridge: {
            getAppBranding: () => null,
            getRelayTelemetryEnabled: () => false,
            setTheme: async () => {},
            ...options.desktopBridge,
          },
        }
      : {}),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("syncBrowserChromeTheme with native window materials", () => {
  it("keeps document root and body transparent while preserving theme-color metadata", async () => {
    const { documentElement, body, meta } = setupDom({
      nativeMaterial: "mica",
      insetComputedBackground: "rgb(18, 18, 18)",
    });
    stubBrowserWindow({ prefersDark: true });

    const { syncBrowserChromeTheme } = await import("./useTheme");
    syncBrowserChromeTheme();

    expect(documentElement.style.backgroundColor).toBe("transparent");
    expect(body.style.backgroundColor).toBe("transparent");
    expect(meta.content).toBe("rgb(18, 18, 18)");

    delete documentElement.dataset.nativeMaterial;
    syncBrowserChromeTheme();

    expect(documentElement.style.backgroundColor).toBe("rgb(18, 18, 18)");
    expect(body.style.backgroundColor).toBe("rgb(18, 18, 18)");
    expect(meta.content).toBe("rgb(18, 18, 18)");
  });

  it("clears stale inline transparent background when falling back to body color", async () => {
    const { documentElement, body, meta } = setupDom({
      nativeMaterial: "vibrancy",
      bodyComputedBackground: "rgb(255, 255, 255)",
      includeInset: false,
    });
    stubBrowserWindow({ prefersDark: false });

    const { syncBrowserChromeTheme } = await import("./useTheme");
    syncBrowserChromeTheme();
    expect(documentElement.style.backgroundColor).toBe("transparent");
    expect(body.style.backgroundColor).toBe("transparent");

    documentElement.dataset.nativeMaterial = "none";
    syncBrowserChromeTheme();
    expect(documentElement.style.backgroundColor).toBe("rgb(255, 255, 255)");
    expect(body.style.backgroundColor).toBe("rgb(255, 255, 255)");
    expect(meta.content).toBe("rgb(255, 255, 255)");
  });
});

describe("useWindowMaterial store sync", () => {
  it("syncs OS transitions and setWindowMaterial updates onto the document and chrome", async () => {
    const { documentElement, body } = setupDom({
      insetComputedBackground: "rgb(0, 0, 0)",
    });

    let currentState: DesktopWindowMaterialState = {
      preference: "auto",
      active: "mica",
      supported: ["auto", "mica", "tabbed", "acrylic", "none"],
    };
    const stateListeners = new Set<(state: DesktopWindowMaterialState) => void>();

    stubBrowserWindow({
      prefersDark: true,
      desktopBridge: {
        getWindowMaterialState: () => ({
          preference: currentState.preference,
          active: currentState.active,
          supported: [...currentState.supported],
        }),
        setWindowMaterial: async (material: DesktopWindowMaterial) => {
          currentState = {
            preference: material,
            active: material === "auto" ? "mica" : material,
            supported: currentState.supported,
          };
          return { ...currentState, supported: [...currentState.supported] };
        },
        onWindowMaterialStateChange: (listener) => {
          stateListeners.add(listener);
          return () => {
            stateListeners.delete(listener);
          };
        },
      },
    });

    const { setWindowMaterial, startWindowMaterialSync } = await import("./useWindowMaterial");
    const stop = startWindowMaterialSync();

    expect(documentElement.dataset.nativeMaterial).toBe("mica");
    expect(documentElement.style.backgroundColor).toBe("transparent");
    expect(body.style.backgroundColor).toBe("transparent");

    // Simulate OS enabling reduced transparency / high contrast while preference stays auto.
    currentState = { ...currentState, active: "none" };
    for (const listener of stateListeners) listener(currentState);

    expect(documentElement.dataset.nativeMaterial).toBeUndefined();
    expect(documentElement.style.backgroundColor).toBe("rgb(0, 0, 0)");
    expect(body.style.backgroundColor).toBe("rgb(0, 0, 0)");

    // Switch material via setWindowMaterial and confirm attribute + transparency restore.
    const updated = await setWindowMaterial("acrylic");
    expect(updated).toEqual({
      preference: "acrylic",
      active: "acrylic",
      supported: ["auto", "mica", "tabbed", "acrylic", "none"],
    });
    expect(documentElement.dataset.nativeMaterial).toBe("acrylic");
    expect(documentElement.style.backgroundColor).toBe("transparent");
    expect(body.style.backgroundColor).toBe("transparent");

    stop();
    expect(stateListeners.size).toBe(0);
  });

  it("stays a no-op when desktop window material APIs are unavailable", async () => {
    const { documentElement, body } = setupDom({
      insetComputedBackground: "rgb(20, 20, 20)",
    });
    stubBrowserWindow({ prefersDark: true });

    const { setWindowMaterial, startWindowMaterialSync } = await import("./useWindowMaterial");
    const stop = startWindowMaterialSync();

    expect(documentElement.dataset.nativeMaterial).toBeUndefined();
    expect(documentElement.style.backgroundColor).toBe("rgb(20, 20, 20)");
    expect(body.style.backgroundColor).toBe("rgb(20, 20, 20)");
    expect(await setWindowMaterial("mica")).toBeNull();

    stop();
  });
});
