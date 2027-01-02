import type {
  DesktopBridge,
  DesktopWindowMaterial,
  DesktopWindowMaterialState,
} from "@t3tools/contracts/ipc";
import { useSyncExternalStore } from "react";

import { syncBrowserChromeTheme } from "./useTheme";

let listeners: Array<() => void> = [];
let cachedBridge: DesktopBridge | undefined;
let cachedState: DesktopWindowMaterialState | null = null;
let hasReadInitialState = false;
let unsubscribeBridge: (() => void) | null = null;

function windowMaterialStatesEqual(
  left: DesktopWindowMaterialState | null,
  right: DesktopWindowMaterialState | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.preference === right.preference &&
    left.active === right.active &&
    left.supported.length === right.supported.length &&
    left.supported.every((value, index) => value === right.supported[index])
  );
}

function applyNativeMaterialToDocument(state: DesktopWindowMaterialState | null): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (state !== null && state.active !== "none") {
    if (root.dataset.nativeMaterial !== state.active) {
      root.dataset.nativeMaterial = state.active;
    }
  } else if (root.dataset.nativeMaterial !== undefined) {
    delete root.dataset.nativeMaterial;
  }
  syncBrowserChromeTheme();
}

function readBridgeState(bridge: DesktopBridge | undefined): DesktopWindowMaterialState | null {
  if (typeof bridge?.getWindowMaterialState !== "function") return null;
  try {
    return bridge.getWindowMaterialState() ?? null;
  } catch {
    return null;
  }
}

function emitChange(): void {
  for (const listener of listeners) listener();
}

function applyNextState(nextState: DesktopWindowMaterialState | null): void {
  const changed = !windowMaterialStatesEqual(cachedState, nextState);
  if (changed) {
    cachedState = nextState;
  }
  applyNativeMaterialToDocument(cachedState);
  if (changed) {
    emitChange();
  }
}

function getSnapshot(): DesktopWindowMaterialState | null {
  if (typeof window === "undefined") return null;
  const bridge = window.desktopBridge;
  if (!hasReadInitialState || bridge !== cachedBridge) {
    cachedBridge = bridge;
    hasReadInitialState = true;
    const nextState = readBridgeState(bridge);
    if (!windowMaterialStatesEqual(cachedState, nextState)) {
      cachedState = nextState;
    }
  }
  return cachedState;
}

function getServerSnapshot(): DesktopWindowMaterialState | null {
  return null;
}

function subscribe(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  listeners.push(listener);

  if (!unsubscribeBridge) {
    const bridge = window.desktopBridge;
    cachedBridge = bridge;
    hasReadInitialState = true;
    const currentState = readBridgeState(bridge);
    const changed = !windowMaterialStatesEqual(cachedState, currentState);
    if (changed) {
      cachedState = currentState;
    }
    if (bridge && typeof bridge.onWindowMaterialStateChange === "function") {
      unsubscribeBridge = bridge.onWindowMaterialStateChange((nextState) => {
        applyNextState(nextState);
      });
    } else {
      unsubscribeBridge = () => {};
    }
    if (cachedState !== null) {
      applyNativeMaterialToDocument(cachedState);
    }
    if (changed) {
      emitChange();
    }
  }

  return () => {
    listeners = listeners.filter((candidate) => candidate !== listener);
    if (listeners.length === 0) {
      unsubscribeBridge?.();
      unsubscribeBridge = null;
    }
  };
}

/** Keeps document native-material state and browser chrome backgrounds aligned with OS changes. */
export function startWindowMaterialSync(): () => void {
  return subscribe(() => {});
}

export async function setWindowMaterial(
  material: DesktopWindowMaterial,
): Promise<DesktopWindowMaterialState | null> {
  if (typeof window === "undefined") return null;
  const setMaterial = window.desktopBridge?.setWindowMaterial;
  if (typeof setMaterial !== "function") return null;
  try {
    const nextState = await setMaterial(material);
    applyNextState(nextState);
    return nextState;
  } catch (error) {
    console.error("Failed to update window material.", error);
    return null;
  }
}

export function useWindowMaterial() {
  const state = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const supported = state !== null && state.supported.length > 1;
  return {
    state,
    supported,
    setWindowMaterial,
  } as const;
}
