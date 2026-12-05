// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Schema from "effect/Schema";
import { ProjectId, ThreadId } from "./baseSchemas.ts";
import { RuntimeMode } from "./orchestration.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const TURNLESS_FIRST_CHARACTER_RUNTIME_MODE = "approval-required";

export const TurnlessFirstTeamInput = Schema.Struct({
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  companyName: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  ),
  folder: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000))),
  companyFolder: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  ),
  agentName: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  ),
  purpose: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000))),
  operationId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9-]{1,80}$/))),
  displayName: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  // Both or neither. Without them the company and team are created with no agent;
  // the lead agent follows once an account is ready, under the same operationId.
  instanceId: Schema.optionalKey(ProviderInstanceId),
  model: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
});
export type TurnlessFirstTeamInput = typeof TurnlessFirstTeamInput.Type;
export const TurnlessFirstTeamResult = Schema.Struct({
  companyId: Schema.optionalKey(Schema.String),
  projectId: ProjectId,
  threadId: ThreadId,
  taskId: Schema.String,
});

export const TurnlessCompanyDirectory = Schema.Struct({
  companies: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      folder: Schema.String,
      projectFolders: Schema.Array(
        Schema.Struct({ projectId: Schema.String, title: Schema.String, folder: Schema.String }),
      ),
      writeExceptions: Schema.Array(Schema.String),
      projectIds: Schema.Array(Schema.String),
      teams: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          folder: Schema.String,
          projectIds: Schema.Array(Schema.String),
          threadIds: Schema.Array(Schema.String),
        }),
      ),
    }),
  ),
});
export type TurnlessCompanyDirectory = typeof TurnlessCompanyDirectory.Type;

export const TurnlessCompanyWriteFoldersUpdateInput = Schema.Struct({
  companyId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  exceptions: Schema.Array(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  ).check(Schema.isMaxLength(32)),
});
export type TurnlessCompanyWriteFoldersUpdateInput =
  typeof TurnlessCompanyWriteFoldersUpdateInput.Type;
export const TurnlessCompanyWriteFoldersUpdateResult = Schema.Struct({
  companyId: Schema.String,
  exceptions: Schema.Array(Schema.String),
});
export type TurnlessCompanyWriteFoldersUpdateResult =
  typeof TurnlessCompanyWriteFoldersUpdateResult.Type;

export const TurnlessProviderSetupInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  action: Schema.Literals(["install", "signIn", "poll", "cancel"]),
});
export type TurnlessProviderSetupInput = typeof TurnlessProviderSetupInput.Type;
export const TurnlessProviderSetupState = Schema.Struct({
  phase: Schema.Literals(["idle", "working", "waiting", "succeeded", "failed", "cancelled"]),
  message: Schema.String,
  authorizationUrl: Schema.NullOr(Schema.String),
});
export type TurnlessProviderSetupState = typeof TurnlessProviderSetupState.Type;

export const TurnlessClaudeApiKeyCheckInput = Schema.Struct({ instanceId: ProviderInstanceId });
export type TurnlessClaudeApiKeyCheckInput = typeof TurnlessClaudeApiKeyCheckInput.Type;
export const TurnlessClaudeApiKeyCheckResult = Schema.Struct({
  status: Schema.Literals(["connected", "rejected", "network-error", "not-configured"]),
});
export type TurnlessClaudeApiKeyCheckResult = typeof TurnlessClaudeApiKeyCheckResult.Type;

export class TurnlessFirstRunError extends Schema.TaggedErrorClass<TurnlessFirstRunError>()(
  "TurnlessFirstRunError",
  { message: Schema.String },
) {}
