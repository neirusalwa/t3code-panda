import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";

/**
 * Vibe exposes four native approval policies: ask, accept-edits, smart-approve,
 * and auto-approve. Each maps 1:1 to a T3 runtime mode.
 */
export const VIBE_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

export const VibeProviderCapabilities = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
  },
  threads: {
    ...AcpProviderCapabilities.threads,
    canReadThreadSnapshot: true,
    canForkThread: true,
    canForkFromTurn: false,
  },
  tools: {
    ...AcpProviderCapabilities.tools,
    supportsMcpTools: true,
  },
  subagents: {
    ...AcpProviderCapabilities.subagents,
    supportsSubagents: true,
    emitsSubagentLifecycle: true,
  },
  checkpointing: {
    ...AcpProviderCapabilities.checkpointing,
    // makeAcpAdapter clears the native session on rollback rather than invoking `_rewind/to`.
    providerCanRollbackConversation: false,
    providerCanReadConversationSnapshot: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;
