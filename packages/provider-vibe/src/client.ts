import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { VibeSettings } from "./settings.ts";

export const vibeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("vibe"),
  label: "Vibe",
  acpRegistryAgentIds: ["mistral-vibe"],
  settingsSchema: VibeSettings,
  signInKey: {
    name: "MISTRAL_API_KEY",
    label: "Mistral API key",
    description: "Optional. Leave blank to use your Mistral Vibe subscription login.",
    placeholder: "Paste API key",
    action: "Use API key",
    choice: "Sign in to Mistral, or use an API key.",
  },
  icon: {
    viewBox: "0 0 28 28",
    fill: { light: "#FA500F", dark: "#FF8205" },
    paths: [
      {
        d: "M0 4H8V8H0ZM20 4H28V8H20Z",
        fill: { light: "#FFD800", dark: "#FFD800" },
      },
      {
        d: "M0 8H12V12H0ZM16 8H28V12H16Z",
        fill: { light: "#FFAF00", dark: "#FFAF00" },
      },
      {
        d: "M0 12H28V16H0Z",
        fill: { light: "#FF8205", dark: "#FF8205" },
      },
      {
        d: "M0 16H8V20H0ZM12 16H16V20H12ZM20 16H28V20H20Z",
        fill: { light: "#FA500F", dark: "#FA500F" },
      },
      {
        d: "M0 20H8V24H0ZM20 20H28V24H20Z",
        fill: { light: "#E10500", dark: "#E10500" },
      },
    ],
  },
});
