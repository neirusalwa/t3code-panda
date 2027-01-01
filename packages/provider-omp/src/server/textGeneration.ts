import { TextGenerationError } from "@t3tools/contracts/git";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { OmpSettings } from "../settings.ts";
import { buildOmpRpcLaunch, resolveOmpLaunchArgs, stripAmbientOmpCredentials } from "./launch.ts";
import { isOmpThinkingLevel } from "./modelCapabilities.ts";
import {
  makeOmpRpcConnection,
  ompRecordField,
  ompRecordString,
  resolveOmpModelSlug,
} from "./rpc.ts";

const OMP_TEXT_GEN_TIMEOUT_MS = 180_000;
const isTextGenerationError = Schema.is(TextGenerationError);

const ompTurnErrorDetail = (errorMessage: string | undefined) => {
  const status = errorMessage?.match(/\b([45]\d\d)\b/)?.[1];
  return status === undefined
    ? "OMP could not generate text: the model provider reported an error."
    : `OMP could not generate text: the model provider returned HTTP ${status}.`;
};

export const makeOmpTextGeneration = Effect.fn("makeOmpTextGeneration")(function* (
  ompSettings: OmpSettings,
  environment?: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const resolvedEnvironment =
    environment ?? stripAmbientOmpCredentials(yield* HostProcess.Environment);

  const runOmpJson: TextGenerationOperations.Runner = Effect.fn("OmpTextGeneration.runOmpJson")(
    function* (request) {
      const { operation, cwd, prompt, modelSelection } = request;
      const resolvedLaunchArgs = resolveOmpLaunchArgs(ompSettings.launchArgs);
      if (!resolvedLaunchArgs.ok) {
        return yield* new TextGenerationError({
          operation,
          detail: resolvedLaunchArgs.message,
        });
      }
      const launch = buildOmpRpcLaunch({
        settings: ompSettings,
        launchArgs: resolvedLaunchArgs.args,
        environment: resolvedEnvironment,
        ephemeral: true,
        disableTools: true,
      });
      const connection = yield* makeOmpRpcConnection({
        command: ompSettings.binaryPath || "omp",
        args: launch.args,
        cwd,
        env: launch.env,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const ready = yield* connection.awaitReady(5_000).pipe(Effect.orElseSucceed(() => undefined));
      if (ready?.supportedProtocolVersions.includes(2)) {
        yield* connection
          .request({ type: "negotiate_protocol", protocolVersion: 2 }, 5_000)
          .pipe(Effect.ignore);
      }

      if (modelSelection.model !== "default") {
        const inventory = yield* connection
          .request({ type: "get_available_models" })
          .pipe(Effect.orElseSucceed(() => undefined));
        const parsed = resolveOmpModelSlug(
          modelSelection.model,
          ompRecordField(inventory, "models"),
        );
        if (parsed === null) {
          return yield* new TextGenerationError({
            operation,
            detail: `OMP model '${modelSelection.model}' must use provider/model format.`,
          });
        }
        yield* connection
          .request({ type: "set_model", provider: parsed.provider, modelId: parsed.modelId })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "OmpRpcError" && error.operation === "set_model"
                ? new TextGenerationError({
                    operation,
                    detail: `OMP rejected model '${modelSelection.model}': ${error.detail ?? "unknown error"}.`,
                    cause: error,
                  })
                : error,
            ),
          );
      }

      const thinking = getModelSelectionStringOptionValue(modelSelection, "thinking");
      if (thinking !== undefined && isOmpThinkingLevel(thinking)) {
        yield* connection
          .request({ type: "set_thinking_level", level: thinking })
          .pipe(Effect.catchTags({ OmpRpcError: () => Effect.void }));
      }

      yield* connection.request({ type: "prompt", message: prompt });

      let turnError: string | undefined;
      while (true) {
        const event = yield* Queue.take(connection.events);
        const type = event["type"];
        if (type === "session_settled" || type === "agent_settled") break;
        if (type === "prompt_result") {
          if (ompRecordString(event, "status") === "error") {
            turnError = ompTurnErrorDetail(
              ompRecordString(ompRecordField(event, "error"), "message"),
            );
          }
          if (event["sessionSettled"] === true) break;
          continue;
        }
        if (
          type === "agent_end" &&
          event["isTerminal"] !== false &&
          event["awaitingAsyncWork"] !== true
        ) {
          break;
        }
        const message = event["message"];
        if (type === "message_end" && ompRecordString(message, "role") === "assistant") {
          turnError =
            ompRecordString(message, "stopReason") === "error"
              ? ompTurnErrorDetail(ompRecordString(message, "errorMessage"))
              : undefined;
        }
      }

      if (turnError !== undefined) {
        return yield* new TextGenerationError({ operation, detail: turnError });
      }
      const data = yield* connection.request({ type: "get_last_assistant_text" });
      const text =
        typeof data === "object" &&
        data !== null &&
        typeof (data as { text?: unknown }).text === "string"
          ? (data as { text: string }).text.trim()
          : "";
      if (!text) {
        return yield* new TextGenerationError({
          operation,
          detail: "OMP returned empty output.",
        });
      }
      return yield* TextGenerationOperations.decodeJsonReply(request, "OMP", text);
    },
    (effect, request) => {
      const { operation } = request;
      return effect.pipe(
        Effect.timeoutOption(OMP_TEXT_GEN_TIMEOUT_MS),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(new TextGenerationError({ operation, detail: "OMP request timed out." })),
            onSome: (value) => Effect.succeed(value),
          }),
        ),
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation,
                detail: "OMP text generation failed.",
                cause,
              }),
        ),
        Effect.scoped,
      );
    },
  );

  return TextGenerationOperations.fromRunner(
    "OmpTextGeneration",
    TextGenerationOperations.withoutInvestigation("OMP", runOmpJson),
  );
});
