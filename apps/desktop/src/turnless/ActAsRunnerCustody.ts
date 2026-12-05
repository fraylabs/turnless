// @effect-diagnostics nodeBuiltinImport:off - Pure host path validation shared with the Electron custody broker.
import * as path from "node:path";

export type RunnerGrant = { connection: string; path: string; minutes: number };
export type RunnerCopy = {
  path: string;
  connection: string;
  issuedAt?: number;
  expiresAt: number;
  /** Legacy source-client ID retained only to revoke copies created before scoped jobs. */
  clientId?: string;
  jobId?: string;
  credentialId?: string;
  seatBearerHash?: string;
  tokenHash: string;
};
export type PendingRunnerJob = {
  connection: string;
  path: string;
  createdAt: number;
  request: {
    schemaVersion: 1;
    clientId: string;
    jobId: string;
    policyRevision: number;
    actions: string[];
    resourceIds: string[];
    origin: string | null;
    expiresAt: number;
    idempotencyKey: string;
  };
};
export type PendingRunnerRevocation = { jobId: string; credentialId: string };
export type RunnerConnections = Record<string, unknown>;

const namePattern = /^[a-z0-9][a-z0-9-]{0,79}$/;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const refuse = (message: string): never => {
  throw new Error(message);
};

export function parseRunnerGrants(
  raw: unknown,
  connections: RunnerConnections,
): Record<string, RunnerGrant> {
  if (raw === undefined) return Object.create(null) as Record<string, RunnerGrant>;
  if (!object(raw) || Object.keys(raw).length > 128)
    return refuse("The ActAs runner grants object is invalid.");
  const runners: Record<string, RunnerGrant> = Object.create(null);
  const paths = new Set<string>();
  for (const [name, value] of Object.entries(raw).sort(([a], [b]) => a.localeCompare(b))) {
    if (
      !namePattern.test(name) ||
      !object(value) ||
      Object.keys(value).some((key) => !["connection", "path", "minutes"].includes(key)) ||
      typeof value.connection !== "string" ||
      !namePattern.test(value.connection) ||
      !connections[value.connection] ||
      typeof value.path !== "string" ||
      !path.isAbsolute(value.path) ||
      value.path !== path.resolve(value.path) ||
      value.path === path.parse(value.path).root ||
      value.path.includes("\0") ||
      value.path.split(path.sep).includes("..") ||
      !Number.isInteger(value.minutes) ||
      Number(value.minutes) < 1 ||
      Number(value.minutes) > 15 ||
      paths.has(value.path)
    )
      return refuse(
        "An ActAs runner grant is invalid; use a named connection, absolute file path and 1–15 minute lifetime.",
      );
    paths.add(value.path);
    runners[name] = {
      connection: value.connection,
      path: value.path,
      minutes: Number(value.minutes),
    };
  }
  return runners;
}

/** Refuse custody changes unless the caller is the selected custody seat. */
export function requireRunnerCustodyWriter(threadId: unknown, custodyOwner?: string): void {
  if (custodyOwner === undefined || threadId !== custodyOwner)
    refuse("Only the ActAs custody seat may change ActAs runner custody.");
}

export function runnerRefreshDelayMs(expiresAt: number, now: number, configuredMinutes: number, issuedAt?: number): number | null {
  const remaining = expiresAt - now;
  if (remaining <= 5_000) return null;
  const lifetimeMs = issuedAt !== undefined && Number.isSafeInteger(issuedAt) && expiresAt > issuedAt
    ? expiresAt - issuedAt : configuredMinutes * 60_000;
  const lead = Math.min(60_000, Math.max(5_000, Math.floor(lifetimeMs / 3)));
  return Math.max(1_000, remaining - lead);
}

export function runnerRetryDelayMs(attempt: number, expiresAt: number, now: number): number {
  const backoff = Math.min(30_000, 1_000 * 2 ** Math.min(Math.max(0, attempt), 5));
  return Math.max(0, Math.min(backoff, expiresAt - now));
}

export function runnerCopyPathCanBeReplaced(existing: boolean, previous: RunnerCopy | undefined, targetPath: string): boolean {
  return !existing || previous?.path === targetPath;
}

export function scheduleRunnerRefresh(input: {
  expiresAt: number;
  issuedAt?: number;
  now: number;
  configuredMinutes: number;
  schedule: (delayMs: number, run: () => void) => unknown;
  refresh: () => Promise<void>;
  failClosed: () => Promise<void>;
}): unknown {
  const refreshDelay = runnerRefreshDelayMs(input.expiresAt, input.now, input.configuredMinutes, input.issuedAt);
  return input.schedule(refreshDelay ?? Math.max(0, input.expiresAt - input.now), () => {
    if (refreshDelay === null) {
      void input.failClosed().catch(() => {});
      return;
    }
    void input.refresh().catch(() => input.failClosed()).catch(() => {});
  });
}

export function activeRunnerConnectionClient(
  clients: unknown,
  clientId: string,
): Record<string, unknown> | undefined {
  if (!Array.isArray(clients)) return undefined;
  const client = clients.find(
    (entry) => object(entry) && entry.id === clientId && !entry.revokedAt,
  );
  return object(client) ? client : undefined;
}

export function parsePendingRunnerJobs(raw: unknown): Record<string, PendingRunnerJob> {
  if (raw === undefined) return Object.create(null) as Record<string, PendingRunnerJob>;
  if (!object(raw) || Object.keys(raw).length > 128) return refuse("Pending ActAs runner jobs are invalid.");
  const pending: Record<string, PendingRunnerJob> = Object.create(null);
  for (const [name, value] of Object.entries(raw)) {
    if (!namePattern.test(name) || !object(value) || !Number.isSafeInteger(value.createdAt) ||
        typeof value.connection !== "string" || !namePattern.test(value.connection) ||
        typeof value.path !== "string" || !path.isAbsolute(value.path) || value.path !== path.resolve(value.path) ||
        !object(value.request)) return refuse("Pending ActAs runner jobs are invalid.");
    const request = value.request;
    if (request.schemaVersion !== 1 || typeof request.clientId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(request.clientId) ||
        typeof request.jobId !== "string" || !/^[A-Za-z0-9._:-]{1,200}$/.test(request.jobId) ||
        !Number.isSafeInteger(request.policyRevision) || Number(request.policyRevision) < 0 ||
        !Array.isArray(request.actions) || request.actions.length === 0 || request.actions.length > 256 ||
        !request.actions.every(item => typeof item === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(item)) ||
        !Array.isArray(request.resourceIds) || request.resourceIds.length === 0 || request.resourceIds.length > 256 ||
        !request.resourceIds.every(item => typeof item === "string" && (item === "*" || /^[A-Za-z0-9_-]{1,160}$/.test(item))) ||
        !(request.origin === null || typeof request.origin === "string" && /^https:\/\//.test(request.origin)) ||
        !Number.isSafeInteger(request.expiresAt) || Number(request.expiresAt) <= Number(value.createdAt) ||
        Number(request.expiresAt) > Number(value.createdAt) + 15 * 60_000 ||
        typeof request.idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(request.idempotencyKey))
      return refuse("Pending ActAs runner jobs are invalid.");
    pending[name] = { connection: value.connection, path: value.path, createdAt: Number(value.createdAt), request: request as PendingRunnerJob["request"] };
  }
  return pending;
}

export function parsePendingRunnerRevocations(raw: unknown): PendingRunnerRevocation[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 256) return refuse("Pending ActAs runner revocations are invalid.");
  const seen = new Set<string>();
  return raw.map(value => {
    if (!object(value) || typeof value.jobId !== "string" || !/^[A-Za-z0-9._:-]{1,200}$/.test(value.jobId) ||
        typeof value.credentialId !== "string" || !/^[A-Za-z0-9._:-]{1,200}$/.test(value.credentialId))
      return refuse("Pending ActAs runner revocations are invalid.");
    const key = value.credentialId;
    if (seen.has(key)) return refuse("Pending ActAs runner revocations are invalid.");
    seen.add(key);
    return { jobId: value.jobId, credentialId: value.credentialId };
  });
}

export async function reconcileRunnerCopyMap(input: {
  runners: Record<string, RunnerGrant>;
  copies: Record<string, RunnerCopy>;
  isCurrent: (name: string, config: RunnerGrant, copy: RunnerCopy) => Promise<boolean>;
  keep: (name: string, config: RunnerGrant, copy: RunnerCopy) => void;
  removeAndRevoke: (name: string, copy: RunnerCopy) => Promise<void>;
  write: (name: string, config: RunnerGrant, previous?: RunnerCopy) => Promise<RunnerCopy>;
}): Promise<Record<string, RunnerCopy>> {
  const copies = { ...input.copies };
  const failures: unknown[] = [];
  for (const [name, copy] of Object.entries(copies)) {
    const config = input.runners[name];
    if (config) continue;
    try {
      await input.removeAndRevoke(name, copy);
      delete copies[name];
    } catch (error) { failures.push(error); }
  }
  for (const [name, config] of Object.entries(input.runners)) {
    const previous = copies[name];
    try {
      if (previous && (await input.isCurrent(name, config, previous))) {
        input.keep(name, config, previous);
        continue;
      }
      copies[name] = await input.write(name, config, previous);
    } catch (error) { failures.push(error); }
  }
  if (failures.length)
    throw new AggregateError(
      failures,
      "ActAs runner copies could not be reconciled: " +
        failures.map((error) => (error instanceof RunnerStepFailure ? error.message : "unexpected error")).join("; "),
    );
  return copies;
}

/** The runner copy step that failed. Messages carry only names, statuses and codes, never values. */
export type RunnerStep = "connection check" | "job issue" | "write" | "revoke";
export class RunnerStepFailure extends Error {
  readonly runner: string;
  readonly step: RunnerStep;
  constructor(runner: string, step: RunnerStep, reason: string) {
    super(`runner ${runner} failed at ${step} (${reason})`);
    this.runner = runner;
    this.step = step;
  }
}

/** A value-free reason: ActAs HTTP status and code, a file-system code, or a fixed custody sentence. */
export function runnerFailureReason(error: unknown, fixedSentence: (error: Error) => boolean): string {
  if (object(error) && error.transport === true) return "ActAs unreachable";
  if (object(error) && Number.isSafeInteger(error.status))
    return `HTTP ${String(error.status)}${typeof error.code === "string" && /^[a-z0-9_]{1,80}$/.test(error.code) ? " " + error.code : ""}`;
  if (object(error) && typeof error.code === "string" && /^E[A-Z]{2,20}$/.test(error.code)) return error.code;
  if (error instanceof Error && fixedSentence(error)) return error.message.replace(/\.$/, "");
  return "unexpected error";
}

export const withinDelegation = (parent: readonly string[], scope: string) =>
  parent.includes(scope) ||
  ((scope === "emails:codes" || scope === "emails:links") && parent.includes("emails:read")) ||
  (scope === "phones:codes" && parent.includes("phones:read"));
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * The actions and resources ActAs will issue a job for: the seat's active rule for this connection, narrowed by
 * the source client exactly as ActAs's effective connection does. The client's own scopes alone can be wider.
 */
export function runnerJobCeiling(
  self: unknown,
  template: Record<string, unknown>,
  clientId: string,
): { actions: string[]; resourceIds: string[] } | undefined {
  const rules = object(self) && object(self.rules) ? self.rules.connections : undefined;
  const rule = Array.isArray(rules)
    ? rules.find((entry) => object(entry) && entry.clientId === clientId && entry.status === "active")
    : undefined;
  if (!object(rule) || !strings(rule.actions) || !strings(rule.resourceIds)) return undefined;
  if (!strings(template.scopes) || !strings(template.resourceIds)) return undefined;
  const scopes = template.scopes;
  const sourceResources = template.resourceIds;
  const sourceOnly = rule.mode === "source-only";
  const actions = sourceOnly ? rule.actions.filter((action) => withinDelegation(scopes, action)) : rule.actions;
  const resourceIds = !sourceOnly
    ? rule.resourceIds
    : sourceResources.includes("*")
      ? rule.resourceIds
      : rule.resourceIds.includes("*")
        ? sourceResources
        : rule.resourceIds.filter((id) => sourceResources.includes(id));
  return actions.length && resourceIds.length ? { actions: [...actions], resourceIds: [...resourceIds] } : undefined;
}
