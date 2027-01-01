import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

const VIBE_AMBIENT_CREDENTIAL_ENV = /^(?:MISTRAL_API_KEY|VIBE_API_KEY)$/iu;

export function stripAmbientVibeCredentials(hostEnvironment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(hostEnvironment).filter(([name]) => !VIBE_AMBIENT_CREDENTIAL_ENV.test(name)),
  );
}

export const vibeInstanceEnvironment = Effect.fn("Vibe.instanceEnvironment")(function* (
  environment: ProviderInstanceEnvironment | undefined,
  hostEnvironment?: NodeJS.ProcessEnv,
) {
  // Ambient API keys inherited from the host would override Vibe's subscription login.
  const baseEnv = stripAmbientVibeCredentials(hostEnvironment ?? (yield* HostProcess.Environment));
  return yield* mergeProviderInstanceEnvironment(environment, baseEnv);
});
