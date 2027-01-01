// Shared with the client settings form; keep schema code browser-safe.
import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeBinaryPathSetting, makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const OmpSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("omp").pipe(
      Schema.annotateKey({
        title: "Command",
        description: "Program to run, as a name or a full path.",
        providerSettingsForm: { placeholder: "omp", clearWhenEmpty: "omit" },
      }),
    ),
    profile: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Profile",
        description: "Optional OMP profile name isolating auth, sessions, settings, and caches.",
        providerSettingsForm: { placeholder: "default", clearWhenEmpty: "omit" },
      }),
    ),
    modelPreset: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Model preset",
        description: "Saved OMP model preset passed via --preset.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    smolModel: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Smol model",
        description: "Fast model for lightweight tasks passed via --smol.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    slowModel: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Slow model",
        description: "Reasoning model for thorough analysis passed via --slow.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    planModel: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Plan model",
        description: "Planning model passed via --plan.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Extra arguments for omp --mode rpc-ui.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: [
      "binaryPath",
      "profile",
      "modelPreset",
      "smolModel",
      "slowModel",
      "planModel",
      "launchArgs",
    ],
  },
);
export type OmpSettings = typeof OmpSettings.Type;
