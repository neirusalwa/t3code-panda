// Shared with the client settings form; keep schema code browser-safe.
import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeBinaryPathSetting, makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const VibeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("vibe-acp").pipe(
      Schema.annotateKey({
        title: "Command",
        description: "Program to run for Vibe ACP sessions, as a name or a full path.",
        providerSettingsForm: { placeholder: "vibe-acp", clearWhenEmpty: "omit" },
      }),
    ),
    appServerBinaryPath: makeBinaryPathSetting("vibe-app-server").pipe(
      Schema.annotateKey({
        title: "App server command",
        description: "Program used for passive Vibe config and model discovery.",
        providerSettingsForm: { placeholder: "vibe-app-server", clearWhenEmpty: "omit" },
      }),
    ),
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Extra arguments passed to vibe-acp.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "appServerBinaryPath", "launchArgs"],
  },
);
export type VibeSettings = typeof VibeSettings.Type;
