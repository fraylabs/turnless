import { WS_METHODS } from "@t3tools/contracts";
import { Atom } from "effect/unstable/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/**
 * Turnless human screens: one snapshot read per refresh, a change stream that says when
 * to read again or that the authorization context was reset, and the user's Inbox answers.
 */
export function createTurnlessHumanEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    previewPack: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless:pack-preview",
      tag: WS_METHODS.companyPackPreview,
    }),
    installPack: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless:pack-install",
      tag: WS_METHODS.companyPackInstall,
    }),
    packChecklist: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless:pack-checklist",
      tag: WS_METHODS.companyPackChecklist,
    }),
    companies: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless:companies",
      tag: WS_METHODS.turnlessCompanies,
    }),
    updateCompanyWriteFolders: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless:company-write-folders-update",
      tag: WS_METHODS.turnlessCompanyWriteFoldersUpdate,
    }),
    createFirstTeam: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless:first-team",
      tag: WS_METHODS.turnlessFirstTeam,
    }),
    setupProvider: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless:provider-setup",
      tag: WS_METHODS.turnlessProviderSetup,
    }),
    checkClaudeApiKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless:claude-api-key-check",
      tag: WS_METHODS.turnlessClaudeApiKeyCheck,
    }),
    browserTabs: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless:browser-tabs",
      tag: WS_METHODS.turnlessBrowserTabs,
    }),
    browserClose: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless:browser-close",
      tag: WS_METHODS.turnlessBrowserClose,
    }),
    browserOwner: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless:browser-owner",
      tag: WS_METHODS.turnlessBrowserOwner,
    }),
    snapshot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-human:snapshot",
      tag: WS_METHODS.turnlessHumanSnapshot,
    }),
    answer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-human:answer",
      tag: WS_METHODS.turnlessHumanAnswer,
    }),
    reply: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-human:reply",
      tag: WS_METHODS.turnlessHumanReply,
    }),
    meetingList: createEnvironmentRpcCommand(runtime, { label: "environment-data:turnless-meeting:list", tag: WS_METHODS.turnlessMeetingList }),
    meetingTranscript: createEnvironmentRpcCommand(runtime, { label: "environment-data:turnless-meeting:transcript", tag: WS_METHODS.turnlessMeetingTranscript }),
    meetingMutate: createEnvironmentRpcCommand(runtime, { label: "environment-data:turnless-meeting:mutate", tag: WS_METHODS.turnlessMeetingMutate }),
    issueList: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-issue:list",
      tag: WS_METHODS.turnlessIssueList,
    }),
    issueRead: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-issue:read",
      tag: WS_METHODS.turnlessIssueRead,
    }),
    team: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-human:team",
      tag: WS_METHODS.turnlessHumanTeam,
    }),
    fix: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-human:fix",
      tag: WS_METHODS.turnlessHumanFix,
    }),
    receipt: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-human:receipt",
      tag: WS_METHODS.turnlessHumanReceipt,
    }),
    // The user's Memory screen: local, read-only reads of the Board record.
    memoryDecisions: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-memory:decisions",
      tag: WS_METHODS.turnlessMemoryDecisions,
    }),
    memoryAgent: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-memory:agent",
      tag: WS_METHODS.turnlessMemoryAgent,
    }),
    memorySearch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:turnless-memory:search",
      tag: WS_METHODS.turnlessMemorySearch,
    }),
    events: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:turnless-human:events",
      tag: WS_METHODS.turnlessHumanEvents,
    }),
  };
}
