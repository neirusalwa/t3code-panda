import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { OmpSettings } from "./settings.ts";

export const ompClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("omp"),
  label: "OMP",
  settingsSchema: OmpSettings,
  installCommand: "npm install -g @oh-my-pi/pi-coding-agent",
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#0F0F0F", dark: "#F5F5F5" },
    paths: [
      {
        d: "M4 5.5C4 4.67 4.67 4 5.5 4H18.5C19.33 4 20 4.67 20 5.5V7.5C20 8.33 19.33 9 18.5 9H16.5V16.5C16.5 17.33 17.17 18 18 18H19C19.55 18 20 18.45 20 19C20 19.55 19.55 20 19 20H17.5C15.57 20 14 18.43 14 16.5V9H10V18.5C10 19.33 9.33 20 8.5 20H7.5C6.67 20 6 19.33 6 18.5V9H5.5C4.67 9 4 8.33 4 7.5V5.5Z",
      },
      {
        d: "M12 11.25L13.25 12.5L12 13.75L10.75 12.5L12 11.25Z",
      },
    ],
  },
});
