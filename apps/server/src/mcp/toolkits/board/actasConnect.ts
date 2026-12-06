// @effect-diagnostics globalFetchInEffect:off - narrow native request to Electron's inherited custody broker; never part of observable API transport.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { createHash } from "node:crypto";
import type { BoardStore } from "@turnless/board-engine";
import { ServerConfig } from "../../../config.ts";
import { isSupportedActAsManagementAction, safeActAsInventoryResult } from "./actasManagementAction.ts";
import { agentScratch, writeBoundaryFor } from "../../../coordination/WriteBoundaries.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { agentRunWorkflow, agentRunWorkflowSeat, holdsSite, runHolds, WORKFLOW_SKILL_PREFIX, workflowSeatId } from "../../agentRunSeats.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectBoardFailure, ProjectBoardService, type ProjectBoardScope } from "../../ProjectBoardService.ts";

type Request =
  | { command: "actas.connect"; connection: string; minutes?: number }
  | { command: "actas.management.import"; path: string; custodyOwner: string }
  | { command: "actas.management.status" }
  | { command: "actas.access.snapshot" }
  | { command: "actas.access.negativeCheck" }
  | { command: "actas.runners.custody"; action: "adopt" | "replace"; runners?: Record<string, { connection: string; path: string; minutes: number }> }
  | { command: "actas.seatBearer.custody"; action: "adopt" | "rotate"; path: string }
  | { command: "actas.seatBearer.custody"; action: "issue"; bindingId?: string | undefined; seatId?: string | undefined }
  | { command: "actas.management.custodyOwner.set"; custodyOwner: string | null }
  | { command: "actas.management.request"; resource: "identities" | "clients" | "domains" | "handoffs" | "vault-grants" | "vault-entries" | "agent-access"; method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; id?: string; action?: "email" | "verify" | "sending" | "revoke" | "accounts" | "policy" | "comparison" | "bindings" | "inventory" | "roster" | "credentials" | "resources"; resourceId?: string; query?: { ownerId?: string; productId?: string; status?: "active" | "pending" | "closed" | "detected"; table?: string; offset?: number }; body?: unknown };
const fail = (detail: string) => new ProjectBoardFailure({ code: "permission_denied", detail });
const managementResultFields = new Set(["id", "name", "ownerId", "productId", "identityId", "localPart", "scopes", "resourceIds",
  "createdAt", "updatedAt", "lastUsedAt", "expiresAt", "revokedAt", "kind", "type", "status", "domain", "domains",
  "email", "address", "label", "title", "description", "purpose", "health", "count", "total", "items",
  "canSend", "pausedReason", "today", "dailyCap", "path", "mailbox", "resourceId", "accepted",
  // Vault grants (no secret values): who may do what on which path.
  "ids", "action", "principalKind", "principalId", "principal_kind", "principal_id", "folder",
  "owner_id", "product_id", "created_at", "revoked_at", "revoked", "grantor_name",
  // Read-only, explicitly projected ActAs seat-access policy/comparison metadata.
  "schemaVersion", "guardVersion", "observedAt", "semantics", "policy", "policyTuples", "restrictionTuples", "tuples",
  "table", "offset", "pageSize", "pageRows", "totalRows", "nextOffset", "complete", "consistency",
  "policyRevision", "policyDigest", "rows", "pageDigest",
  "digest", "counts", "revision", "bindings", "bindingId", "installationId", "seatId", "binding_id", "installation_id",
  "seat_id", "identity_id", "identity_owner_id", "identity_product_id", "identity_status", "created_at",
  "identity_field", "removed", "type", "provider", "method", "revision", "principal_kind", "principal_id",
  "product_id", "resource_id", "login_resource_id", "login_origin", "scopes_json", "resource_ids_json",
  "identity_fields_json", "management_id", "management_parent_exists", "expires_at", "state", "match", "actions", "fields", "origin", "source", "explicit", "defaultAccess", "constraints",
  "identityFields", "origins", "inbox", "sender", "subject", "urlHost", "urlPathPrefix", "active", "revoked",
  "resourceIds", "resourceId", "entryKind", "accountStatus", "accountId", "loginOrigin", "sessionPath",
  "sessionResourceId", "sessionLoginPath", "sourceClientId", "allowedFields", "deleted", "pathMatch", "ruleKind",
  // Policy document rule arrays, so the custody seat can PUT the read document back with one rule changed.
  "vault", "connections", "clientId", "mode",
  // Policy dry-run preview (names, paths, permission words and counts; no values).
  "dryRun", "from", "to", "summary", "seatsChanged", "itemsGaining", "itemsLosing", "runnersLosingAccess", "sharedLogins",
  "warnings", "seats", "agent", "rules", "change", "scope", "gains", "loses", "actionsGained", "actionsLost",
  "runners", "runner", "resourcesGained", "resourcesLost", "agents"]);
export function safeManagementResult(value: unknown, includeDnsRecords = false): unknown {
  if (Array.isArray(value)) return value.map(entry => safeManagementResult(entry, includeDnsRecords));
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  // Strings inside arrays too (resourceIds); keys are already filtered.
  if (typeof value === "string") return value.length <= 2000 ? value : undefined;
  if (typeof value !== "object") return undefined;
  const safe: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (includeDnsRecords && key === "records" && Array.isArray(child)) {
      safe.records = child.map(record => {
        if (!record || typeof record !== "object" || Array.isArray(record)) return undefined;
        const dnsRecord: Record<string, string | number> = {};
        for (const field of ["type", "name", "value", "priority"] as const) {
          const entry = (record as Record<string, unknown>)[field];
          if (field === "priority" && typeof entry === "number") dnsRecord[field] = entry;
          else if (field !== "priority" && typeof entry === "string" && entry.length <= 2000) dnsRecord[field] = entry;
        }
        return dnsRecord;
      }).filter(record => record !== undefined);
      continue;
    }
    if (!managementResultFields.has(key)) continue;
    if (key === "scopes" && Array.isArray(child)) {
      safe.scopes = child.filter((scope): scope is string => typeof scope === "string" && scope.length <= 200);
      continue;
    }
    const sanitized = typeof child === "string" ? (child.length <= 2000 ? child : undefined) : safeManagementResult(child, includeDnsRecords);
    if (sanitized !== undefined) safe[key] = sanitized;
  }
  return safe;
}

export function safeSeatBearerCustodyResult(value: unknown): { adopted: true; seatId: string; fingerprint: string } | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const fields = value as Record<string, unknown>;
  return fields.adopted === true && typeof fields.seatId === "string" && fields.seatId.length > 0 &&
    fields.seatId.length <= 200 && typeof fields.fingerprint === "string" && /^[a-f0-9]{20}$/.test(fields.fingerprint)
    ? { adopted: true, seatId: fields.seatId, fingerprint: fields.fingerprint } : undefined;
}

/** Issue receipt: identifiers, expiry and a short fingerprint only; never the credential. */
export function safeSeatBearerIssueResult(value: unknown): {
  issued: true; seatId: string; bindingId: string; credentialId: string; expiresAt: number; fingerprint: string;
} | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const fields = value as Record<string, unknown>;
  const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(v);
  return fields.issued === true && id(fields.seatId) && id(fields.bindingId) && id(fields.credentialId) &&
    Number.isSafeInteger(fields.expiresAt) && typeof fields.fingerprint === "string" && /^[a-f0-9]{20}$/.test(fields.fingerprint)
    ? { issued: true, seatId: fields.seatId, bindingId: fields.bindingId, credentialId: fields.credentialId,
      expiresAt: fields.expiresAt as number, fingerprint: fields.fingerprint } : undefined;
}

/** The seat-visible reason for a refused custody request; only fixed codes and numbers cross. */
export function custodyRefusalDetail(status: number, body: unknown): string {
  const fields = typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (status === 413)
    return fields.code === "custody_body_too_large" && Number.isSafeInteger(fields.limitBytes)
      ? `ActAs custody request too large (custody_body_too_large, limit ${fields.limitBytes} bytes).`
      : "ActAs custody request too large (custody_body_too_large).";
  return typeof fields.error === "string" ? fields.error : "ActAs custody refused the request.";
}

/**
 * The complete native roster ActAs seat access is enrolled against: the active Board members plus the versions of
 * their active roster rows. Host custody checks enrollment and the roster keepalive against this same proof.
 */
const installedTable = (store: BoardStore, name: string) =>
  Boolean(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));

export function nativeActAsRoster(store: BoardStore, memberIds: readonly string[]) {
  const activeThreadIds = [...new Set(memberIds)].sort();
  const active = new Set(activeThreadIds);
  let rosterRows: Array<{ project_id: string; native_thread_id: string; version: number }> = [];
  const installed = installedTable(store, "turnless_agent_roster");
  if (installed) {
    const rows = store.db.prepare("SELECT project_id,native_thread_id,version FROM turnless_agent_roster WHERE lifecycle='active'")
      .all() as Array<Record<string, unknown>>;
    rosterRows = rows.filter((row): row is Record<string, unknown> & { project_id: string; native_thread_id: string; version: number } =>
      typeof row.project_id === "string" && typeof row.native_thread_id === "string" && Number.isSafeInteger(row.version) &&
      active.has(row.native_thread_id))
      .map((row) => ({ project_id: row.project_id, native_thread_id: row.native_thread_id, version: row.version }))
      .sort((a, b) => a.project_id.localeCompare(b.project_id) || a.native_thread_id.localeCompare(b.native_thread_id));
  }
  // Each applied workflow is a seat of its own in ActAs (a UUID from its wf- skill's name and creation), so its access
  // is its own and its runs never borrow their character's. Host custody lets that seat act only for a live run.
  const workflows = installedTable(store, "turnless_skills")
    ? (store.db.prepare("SELECT name, created_at FROM turnless_skills WHERE substr(name,1,?)=?")
      .all(WORKFLOW_SKILL_PREFIX.length, WORKFLOW_SKILL_PREFIX) as Array<Record<string, unknown>>)
      .flatMap((row) => typeof row.name === "string" && typeof row.created_at === "string" &&
        /^wf-[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/.test(row.name) ? [workflowSeatId(row.name, row.created_at)] : [])
      .sort()
    : [];
  if (workflows.length) activeThreadIds.push(...workflows.filter((seat) => !active.has(seat)));
  activeThreadIds.sort();
  const nativeRosterProofDigest = createHash("sha256").update(JSON.stringify(workflows.length
    ? { activeThreadIds: [...activeThreadIds].sort(), rosterRows, workflows }
    : { activeThreadIds: [...activeThreadIds].sort(), rosterRows })).digest("hex");
  return { activeThreadIds, nativeRosterProofDigest };
}

export const actasConnect = Effect.fn("Turnless.actasConnect")(function* (
  scope: ProjectBoardScope, request: Request,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  // Even diagnostic Dev open-MCP must not be able to name a seat and mint its credential.
  if (invocation.providerSessionId.startsWith("dev-open-"))
    return yield* fail("ActAs requires an authenticated seat session, not Dev open MCP.");
  if (request.command === "actas.connect") {
    const holds = runHolds(invocation.agentRunThreadId);
    if (!holdsSite(holds, request.connection))
      return yield* fail("This agent run doesn't hold that ActAs connection (agent.run holds.sites).");
  }
  const board = yield* ProjectBoardService;
  const accessEnrollmentWrite = request.command === "actas.management.request" && request.resource === "agent-access" &&
    request.method === "PUT";
  const rosterSnapshot = yield* board.roster(scope, (store, principal) =>
    request.command !== "actas.access.snapshot" && !accessEnrollmentWrite
      ? { activeThreadIds: [...new Set(principal.memberIds)].sort() }
      : nativeActAsRoster(store, principal.memberIds), undefined, { readOnly: true });
  const { activeThreadIds } = rosterSnapshot;
  if (!activeThreadIds?.includes(scope.invokingThreadId)) return yield* fail("Only an active company seat can use ActAs connections.");
  // custody-owner-only commands (runner custody, seat-bearer custody, enrollment PUTs) are decided by host custody:
  // Only the named ActAs custody owner may run these commands.
  let administrator = false;
  if (request.command !== "actas.connect") {
    const admins = (yield* board.admins(scope, { command: "admins" })) as { administrators: string[] };
    administrator = admins.administrators.includes(scope.invokingThreadId);
    if ((request.command === "actas.management.import" || request.command === "actas.management.status" ||
      request.command === "actas.access.snapshot" ||
      request.command === "actas.access.negativeCheck" ||
      request.command === "actas.management.custodyOwner.set") && !administrator)
      return yield* fail("Only company administrators can manage ActAs custody.");
    if (request.command === "actas.management.import" && request.custodyOwner) {
      const owner = yield* board.roster(scope, (_store, principal) => principal.memberIds.includes(request.custodyOwner!), undefined, { readOnly: true });
      if (!owner) return yield* fail("Choose an active company seat as the ActAs custody owner.");
    }
    if (request.command === "actas.management.custodyOwner.set" && request.custodyOwner !== null) {
      const owner = yield* board.roster(scope, (_store, principal) => principal.memberIds.includes(request.custodyOwner!), undefined, { readOnly: true });
      if (!owner) return yield* fail("Choose an active company seat as the ActAs custody owner.");
    }
  }
  const configuration = yield* Effect.serviceOption(ServerConfig);
  const broker = Option.getOrUndefined(configuration)?.actasCustody;
  if (!broker) return yield* fail("ActAs management custody is not available in this desktop. Load it through the local Turnless app.");
  let operation: Record<string, unknown>;
  if (request.command === "actas.management.import") {
    operation = { operation: "import", path: request.path, administrator, custodyOwner: request.custodyOwner };
  } else if (request.command === "actas.management.status") {
    operation = { operation: "status", administrator };
  } else if (request.command === "actas.access.snapshot") {
    if (!administrator) return yield* fail("Only company administrators can read ActAs access comparison metadata.");
    if (!("nativeRosterProofDigest" in rosterSnapshot)) return yield* fail("The current native roster proof is unavailable.");
    operation = { operation: "legacy-access-snapshot", administrator, activeThreadIds,
      nativeRosterProofDigest: rosterSnapshot.nativeRosterProofDigest };
  } else if (request.command === "actas.access.negativeCheck") {
    if (!administrator) return yield* fail("Only company administrators can run ActAs access checks.");
    operation = { operation: "agent-access-negative-check", administrator };
  } else if (request.command === "actas.management.custodyOwner.set") {
    operation = { operation: "set-custody-owner", administrator, custodyOwner: request.custodyOwner };
  } else if (request.command === "actas.runners.custody") {
    if ((request.action === "adopt" && request.runners !== undefined) ||
      (request.action === "replace" && request.runners === undefined))
      return yield* fail("Adopt runner custody without a body, or replace it with the complete runner map.");
    operation = { operation: "runner-custody", threadId: scope.invokingThreadId, action: request.action,
      ...(request.runners === undefined ? {} : { runners: request.runners }) };
  } else if (request.command === "actas.seatBearer.custody") {
    operation = request.action === "issue"
      ? { operation: "seat-bearer-custody", threadId: scope.invokingThreadId, action: "issue",
        ...(request.bindingId === undefined ? {} : { bindingId: request.bindingId }),
        ...(request.seatId === undefined ? {} : { seatId: request.seatId }) }
      : { operation: "seat-bearer-custody", threadId: scope.invokingThreadId, action: request.action, path: request.path };
  } else if (request.command === "actas.management.request") {
    if (!isSupportedActAsManagementAction(request))
      return yield* fail("Use email or revoke only for POST identities with an id; resources only for POST identities with an agt_ identity id, a resourceId and no body; vault-grants only as GET (query ownerId), POST (body) or DELETE (grant id) with no action; verify only for POST domains with a hostname id and exactly ownerId, sending only for GET/PATCH identities with an id and canSend boolean on PATCH, agent-access policy/comparison/bindings/inventory GETs with their documented bounded query, accounts only for GET identities with an identity id and optional query {status}, vault-entries only as GET with query {ownerId, productId?}, exact roster/bindings/policy enrollment PUT bodies from the custody seat, or DELETE agent-access with action bindings or credentials and one id (no body, no query) from the custody seat.");
    if (request.query !== undefined && request.method !== "GET")
      return yield* fail("ActAs management query parameters are supported only for GET requests.");
    operation = { operation: "management-call", threadId: scope.invokingThreadId, method: request.method,
      resource: request.resource, ...(request.id ? { id: request.id } : {}), ...(request.action ? { action: request.action } : {}),
      ...(request.resourceId === undefined ? {} : { resourceId: request.resourceId }),
      ...(request.query === undefined ? {} : { query: request.query }),
      ...(request.body === undefined ? {} : { body: request.body }),
      ...(accessEnrollmentWrite && "nativeRosterProofDigest" in rosterSnapshot
        ? { activeThreadIds, nativeRosterProofDigest: rosterSnapshot.nativeRosterProofDigest } : {}) };
  } else if (request.command === "actas.connect") {
    const query = yield* ProjectionSnapshotQuery;
    const snapshot = yield* query.getShellSnapshot().pipe(Effect.mapError(() => fail("The seat workspace could not be read.")));
    // A workflow's run connects as its workflow, into its own folder; never as its character.
    const runId = invocation.agentRunThreadId;
    const workflow = agentRunWorkflow(runId);
    const asThread = workflow === undefined ? scope.invokingThreadId : runId!;
    const thread = snapshot.threads.find(t => t.id === asThread && t.archivedAt === null);
    const project = snapshot.projects.find(p => p.id === scope.projectId);
    if (!thread || !project) return yield* fail("The seat workspace is no longer available.");
    const scratch = yield* Effect.try({
      try: () => writeBoundaryFor({ threadId: asThread,
        cwd: thread.worktreePath ?? project.workspaceRoot })?.scratch ?? agentScratch(project.workspaceRoot, asThread),
      catch: () => fail("The seat temporary folder could not be prepared."),
    });
    operation = workflow === undefined
      ? { operation: "connect", connection: request.connection,
        minutes: request.minutes ?? 15, threadId: scope.invokingThreadId, scratch }
      : { operation: "connect", connection: request.connection,
        minutes: request.minutes ?? 15, threadId: agentRunWorkflowSeat(runId)!, runId, scratch };
  } else {
    return yield* fail("Use a supported ActAs access or management command.");
  }
  const operationBody = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(operation).pipe(
    Effect.mapError(() => fail("ActAs custody request could not be prepared.")),
  );
  // The capability and response bodies containing secrets never go into errors or logs.
  const result = yield* Effect.tryPromise({
    try: async () => {
      const response = await fetch(broker.url, {
        method: "POST", headers: { Authorization: "Bearer " + broker.token, "Content-Type": "application/json" },
        body: operationBody, signal: AbortSignal.timeout(120000), redirect: "error",
      });
      const body = await response.json().catch(() => undefined) as { result?: unknown; error?: string } | undefined;
      if (!response.ok) throw fail(custodyRefusalDetail(response.status, body));
      if (!body) throw fail("ActAs custody returned an invalid response.");
      const value = body.result;
      if (typeof value !== "object" || value === null) throw fail("ActAs custody returned an invalid response.");
      // Keep an explicit response allow-list. No credential, API body, grants or broker capability.
      const fields = value as Record<string, unknown>;
      if (request.command === "actas.connect" && typeof fields.path === "string" && typeof fields.expiresAt === "string")
        return { path: fields.path, expiresAt: fields.expiresAt };
      if (request.command === "actas.management.import" && typeof fields.label === "string" && typeof fields.fingerprint === "string")
        return { label: fields.label, fingerprint: fields.fingerprint };
      if (request.command === "actas.management.status" && typeof fields.stored === "boolean" && typeof fields.loaded === "boolean")
        return { stored: fields.stored, loaded: fields.loaded, pending: typeof fields.pending === "string" ? fields.pending : null,
          ...(typeof fields.label === "string" ? { label: fields.label } : {}),
          ...(typeof fields.fingerprint === "string" ? { fingerprint: fields.fingerprint } : {}),
          ...(typeof fields.custodyOwner === "string" || fields.custodyOwner === null ? { custodyOwner: fields.custodyOwner } : {}),
          ...(Array.isArray(fields.seatBearers) ? { seatBearers: fields.seatBearers.flatMap((entry) => {
            const bearer = entry as Record<string, unknown>;
            return typeof entry === "object" && entry !== null && typeof bearer.seatId === "string" && bearer.seatId.length <= 200 &&
              typeof bearer.fingerprint === "string" && /^[a-f0-9]{20}$/.test(bearer.fingerprint) &&
              (typeof bearer.expiresAt === "string" || bearer.expiresAt === null)
              ? [{ seatId: bearer.seatId, fingerprint: bearer.fingerprint, expiresAt: bearer.expiresAt }] : [];
          }) } : {}),
        };
      const hex64 = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
      if (request.command === "actas.access.snapshot" && fields.schemaVersion === 1 &&
        fields.adapterStatus === "actas-enforced" && hex64(fields.installationId) && Number.isSafeInteger(fields.rosterRevision) &&
        hex64(fields.rosterDigest) && hex64(fields.nativeRosterProofDigest) &&
        Array.isArray(fields.activeSeatIds) && fields.activeSeatIds.length <= 500 &&
        fields.activeSeatIds.every((seatId) => typeof seatId === "string") &&
        typeof fields.policy === "object" && fields.policy !== null &&
        Number.isSafeInteger((fields.policy as Record<string, unknown>).revision) &&
        hex64((fields.policy as Record<string, unknown>).digest) &&
        Array.isArray(fields.seats) && fields.seats.length <= 500 && fields.seats.every((seat) => {
          const value = seat as Record<string, unknown>;
          return typeof seat === "object" && seat !== null && typeof value.seatId === "string" &&
            typeof value.hasBinding === "boolean" && typeof value.issued === "boolean" &&
            (typeof value.expiresAt === "string" || value.expiresAt === null) &&
            (value.state === undefined || value.state === "none" || value.state === "expired" || value.state === "live") &&
            (value.failing === undefined || value.failing === null || (typeof value.failing === "string" && value.failing.length <= 300));
        })) {
        const policy = fields.policy as { revision: number; digest: string };
        return { schemaVersion: 1, adapterStatus: "actas-enforced", installationId: fields.installationId,
          rosterRevision: fields.rosterRevision, rosterDigest: fields.rosterDigest,
          actAsRosterDigest: hex64(fields.actAsRosterDigest) ? fields.actAsRosterDigest : null,
          actAsRosterExpiresAt: typeof fields.actAsRosterExpiresAt === "string" && Number.isFinite(Date.parse(fields.actAsRosterExpiresAt))
            ? fields.actAsRosterExpiresAt : null,
          nativeRosterProofDigest: fields.nativeRosterProofDigest, activeSeatIds: fields.activeSeatIds,
          policy: { revision: policy.revision, digest: policy.digest },
          seats: (fields.seats as Array<{ seatId: string; hasBinding: boolean; issued: boolean; expiresAt: string | null;
            state?: string; failing?: string | null }>)
            .map(({ seatId, hasBinding, issued, expiresAt, state, failing }) => ({ seatId, hasBinding, issued, expiresAt,
              ...(state === undefined ? {} : { state }), ...(failing ? { failing } : {}) })),
          negativeCheck: fields.negativeCheck };
      }
      if (request.command === "actas.access.negativeCheck" && typeof fields.check === "object" && fields.check !== null) {
        const check = fields.check as Record<string, unknown>;
        if (check.performed === true && typeof check.passed === "boolean" &&
          (typeof check.status === "number" || check.status === null) &&
          ["synthetic-seat-rejected", "unexpected-status", "unavailable", "invalid-configured-api", "invalid-installation-id"].includes(String(check.reason)))
          return { check: { performed: true, passed: check.passed, status: check.status, reason: check.reason } };
      }
      if (request.command === "actas.management.custodyOwner.set" &&
        (typeof fields.custodyOwner === "string" || fields.custodyOwner === null))
        return { custodyOwner: fields.custodyOwner };
      if (request.command === "actas.seatBearer.custody") {
        const adopted = request.action === "issue" ? safeSeatBearerIssueResult(fields) : safeSeatBearerCustodyResult(fields);
        if (adopted) return adopted;
      }
      if (request.command === "actas.runners.custody" && fields.active === true && Number.isSafeInteger(fields.runnerCount))
        return { active: true, runnerCount: fields.runnerCount };
      if (request.command === "actas.management.request" && Object.hasOwn(fields, "data") &&
        (request.resource === "vault-entries" || request.action === "accounts")) {
        const inventory = safeActAsInventoryResult(request.resource === "vault-entries" ? "vault-entries" : "identity-accounts", fields.data);
        if (inventory) return { data: inventory };
        throw fail("ActAs custody returned an invalid inventory listing.");
      }
      if (request.command === "actas.management.request" && Object.hasOwn(fields, "data"))
      return { data: request.resource === "agent-access"
        ? safeManagementResult(fields.data)
        : safeManagementResult(fields.data, request.resource === "domains") };
      throw fail("ActAs custody returned an invalid response.");
    },
    catch: (error) => Schema.is(ProjectBoardFailure)(error) ? error : fail("ActAs custody could not complete this request. Check the desktop and try again."),
  });
  return result;
});
