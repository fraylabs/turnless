import { getMcpToolListHash } from "./McpToolList.ts";
import { createHmac } from "node:crypto";
import { DEV_OPEN_MCP_INCLUDED, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpServer } from "effect/unstable/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpProviderSession from "./McpProviderSession.ts";
import { actingSeat, agentRunWorkflow } from "./agentRunSeats.ts";

export interface McpCredentialRequest {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly previewEnabled?: boolean;
  readonly actasVault?: { readonly url: string; readonly brokerToken: string };
}

export interface McpIssuedCredential {
  readonly config: McpProviderSession.McpProviderSessionConfig;
}

export interface McpSessionRegistryShape {
  readonly issue: (request: McpCredentialRequest) => Effect.Effect<McpIssuedCredential>;
  /**
   * DEV ONLY: act as a named thread without a token. Present only in builds whose brand sets
   * devOpenMcp (DEV_OPEN_MCP_INCLUDED), and enabled there only when TURNLESS_DEV_OPEN_MCP=1.
   * Never in production.
   */
  readonly resolveDevOpen?: (
    threadId: string,
  ) => Effect.Effect<McpInvocationContext.McpInvocationScope | undefined>;
  readonly resolve: (
    rawToken: string,
  ) => Effect.Effect<McpInvocationContext.McpInvocationScope | undefined>;
  /** Renew only the credential whose authenticated request completed admission. */
  readonly renewAuthorized: (rawToken: string, providerSessionId: string) => Effect.Effect<void>;
  /**
   * Records a sign of life for every credential bound to `threadId`. Provider
   * turns call this so that a session which is plainly alive keeps its
   * credential even when it goes a long time without touching an MCP tool.
   */
  readonly touch: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
}

export class McpSessionRegistry extends Context.Service<
  McpSessionRegistry,
  McpSessionRegistryShape
>()("t3/mcp/McpSessionRegistry") {}

interface CredentialRecord {
  readonly tokenHash: string;
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly lastAliveAt: number;
}

interface RegistryState {
  readonly records: ReadonlyMap<string, CredentialRecord>;
}

export interface McpSessionRegistryOptions {
  readonly livenessWindowMs?: number;
  readonly now?: () => number;
}

/**
 * How long a credential outlives the last sign of life from its provider
 * session.
 *
 * Liveness is refreshed by admitted MCP requests and `touch` on provider turns.
 * Credential lookup alone cannot renew access: authentication happens before
 * capability and resource checks, so refused traffic must not extend the grant.
 * A provider session that is still doing work keeps its credential even when
 * it goes a long time between browser tool calls. This window therefore bounds
 * credentials whose session died without a clean stop — the normal paths
 * (`stopSession`, `stopAll`) revoke eagerly and do not wait for it.
 *
 * The bound matters because `/mcp` is mounted outside the environment auth
 * stack and is reachable on whatever host the server binds to, so this token is
 * the only thing guarding the preview toolkit on a remote-reachable server.
 */
const DEFAULT_LIVENESS_WINDOW_MS = 24 * 60 * 60 * 1_000;

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const tokenFromBytes = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

const getHttpMcpEndpointHost = (hostname: string): string => {
  const normalized = hostname.toLowerCase();
  const endpointHostname =
    normalized === "0.0.0.0" || normalized === "::" || normalized === "[::]"
      ? "127.0.0.1"
      : hostname;
  return endpointHostname.includes(":") && !endpointHostname.startsWith("[")
    ? `[${endpointHostname}]`
    : endpointHostname;
};

const makeWithOptions = Effect.fn("McpSessionRegistry.make")(function* (
  options: McpSessionRegistryOptions = {},
) {
  const crypto = yield* Crypto.Crypto;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const httpServer = yield* HttpServer.HttpServer;
  const state = yield* SynchronizedRef.make<RegistryState>({ records: new Map() });
  const currentTimeMillis = options.now ? Effect.sync(options.now) : Clock.currentTimeMillis;
  const livenessWindowMs = options.livenessWindowMs ?? DEFAULT_LIVENESS_WINDOW_MS;
  const endpoint =
    httpServer.address._tag === "TcpAddress"
      ? `http://${getHttpMcpEndpointHost(httpServer.address.hostname)}:${httpServer.address.port}/mcp`
      : "http://127.0.0.1/mcp";

  const hashToken = (token: string) =>
    crypto
      .digest("SHA-256", new TextEncoder().encode(token))
      .pipe(Effect.map(bytesToHex), Effect.orDie);

  const pruneDead = (records: ReadonlyMap<string, CredentialRecord>, timestamp: number) => {
    const next = new Map(
      Array.from(records).filter(
        ([, record]) => timestamp - record.lastAliveAt <= livenessWindowMs,
      ),
    );
    return next.size === records.size ? records : next;
  };

  const issue: McpSessionRegistryShape["issue"] = Effect.fn("McpSessionRegistry.issue")(
    function* (request) {
      const issuedAt = yield* currentTimeMillis;
      const providerSessionId = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
      const rawToken = yield* crypto.randomBytes(32).pipe(Effect.map(tokenFromBytes), Effect.orDie);
      const tokenHash = yield* hashToken(rawToken);
      // An agent.run thread acts as its character: the vault capability is the
      // character's. Unmapped, it acts as nobody and gets none.
      const seat = actingSeat(request.threadId);
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        threadId: ThreadId.make(request.threadId),
        providerSessionId,
        providerInstanceId: ProviderInstanceId.make(request.providerInstanceId),
        capabilities: new Set(request.previewEnabled === false ? [] : ["preview"]),
        issuedAt,
      };
      yield* SynchronizedRef.update(state, ({ records }) => {
        const next = new Map(pruneDead(records, issuedAt));
        next.set(tokenHash, { tokenHash, scope, lastAliveAt: issuedAt });
        return { records: next };
      });
      return {
        config: {
          environmentId,
          threadId: scope.threadId,
          providerSessionId,
          providerInstanceId: scope.providerInstanceId,
          endpoint,
          toolListHash: getMcpToolListHash(),
          previewEnabled: request.previewEnabled !== false,
          authorizationHeader: `Bearer ${rawToken}`,
          ...(seat !== undefined && seat !== request.threadId
            ? { seatThreadId: ThreadId.make(seat) }
            : {}),
          ...(request.actasVault && seat !== undefined
            ? {
                actasVault: {
                  url: request.actasVault.url,
                  // A workflow's run holds a capability for this run alone: host custody
                  // turns it into the workflow's access while the run is live, never the character's.
                  token: agentRunWorkflow(request.threadId) !== undefined
                    ? actasVaultRunToken(request.threadId, request.actasVault.brokerToken)
                    : ThreadId.make(seat) +
                      "." +
                      createHmac("sha256", request.actasVault.brokerToken)
                        .update("actas-vault-seat:" + seat)
                        .digest("base64url"),
                },
              }
            : {}),
          issuedAt,
        },
      };
    },
  );

  const resolve: McpSessionRegistryShape["resolve"] = Effect.fn("McpSessionRegistry.resolve")(
    function* (rawToken) {
      if (rawToken.length === 0) return undefined;
      const tokenHash = yield* hashToken(rawToken);
      const timestamp = yield* currentTimeMillis;
      return yield* SynchronizedRef.modify(state, ({ records }) => {
        const current = pruneDead(records, timestamp);
        const record = current.get(tokenHash);
        if (!record) return [undefined, { records: current }] as const;
        // An agent.run thread calls as its character, while its run is live.
        const seat = actingSeat(record.scope.threadId);
        if (seat === undefined) return [undefined, { records: current }] as const;
        const scope =
          seat === record.scope.threadId
            ? record.scope
            : {
                ...record.scope,
                threadId: ThreadId.make(seat),
                agentRunThreadId: record.scope.threadId,
              };
        return [scope, { records: current }] as const;
      });
    },
  );

  const touch: McpSessionRegistryShape["touch"] = Effect.fn("McpSessionRegistry.touch")(
    function* (threadId) {
      const timestamp = yield* currentTimeMillis;
      yield* SynchronizedRef.update(state, ({ records }) => {
        const current = pruneDead(records, timestamp);
        const next = new Map(current);
        for (const [tokenHash, record] of current) {
          if (record.scope.threadId === threadId) {
            next.set(tokenHash, { ...record, lastAliveAt: timestamp });
          }
        }
        return { records: next };
      });
    },
  );

  const renewAuthorized: McpSessionRegistryShape["renewAuthorized"] = Effect.fn(
    "McpSessionRegistry.renewAuthorized",
  )(function* (rawToken, providerSessionId) {
    if (rawToken.length === 0) return;
    const tokenHash = yield* hashToken(rawToken);
    const timestamp = yield* currentTimeMillis;
    yield* SynchronizedRef.update(state, ({ records }) => {
      const record = records.get(tokenHash);
      // A completed admitted call is a sign of life even after a long operation.
      // Revoked/pruned credentials and replacements cannot be resurrected.
      if (!record || record.scope.providerSessionId !== providerSessionId) return { records };
      const next = new Map(pruneDead(records, timestamp));
      next.set(tokenHash, { ...record, lastAliveAt: timestamp });
      return { records: next };
    });
  });

  const revokeWhere = (predicate: (record: CredentialRecord) => boolean) =>
    SynchronizedRef.update(state, ({ records }) => ({
      records: new Map(Array.from(records).filter(([, record]) => !predicate(record))),
    }));

  // Builds without the dev-only open MCP have no such property at all, so the bundle keeps no
  // trace of it.
  const devOpen = DEV_OPEN_MCP_INCLUDED
    ? {
        resolveDevOpen: Effect.fn("McpSessionRegistry.resolveDevOpen")(function* (
          threadId: string,
        ) {
          if (
            !DEV_OPEN_MCP_INCLUDED ||
            process.env.TURNLESS_DEV_OPEN_MCP !== "1" ||
            threadId.trim().length === 0
          )
            return undefined;
          const issuedAt = yield* currentTimeMillis;
          return {
            environmentId,
            threadId: ThreadId.make(threadId.trim()),
            providerSessionId: `dev-open-${threadId.trim()}`,
            providerInstanceId: ProviderInstanceId.make("external"),
            capabilities: new Set(["preview"]),
            issuedAt,
          } satisfies McpInvocationContext.McpInvocationScope;
        }),
      }
    : {};

  return McpSessionRegistry.of({
    issue,
    resolve,
    renewAuthorized,
    ...devOpen,
    touch,
    revokeProviderSession: Effect.fn("McpSessionRegistry.revokeProviderSession")(
      function* (providerSessionId) {
        yield* revokeWhere((record) => record.scope.providerSessionId === providerSessionId);
      },
    ),
    revokeThread: Effect.fn("McpSessionRegistry.revokeThread")(function* (threadId) {
      yield* revokeWhere((record) => record.scope.threadId === threadId);
    }),
    revokeAll: SynchronizedRef.set(state, { records: new Map() }),
  });
});

let activeMcpSessionRegistry: McpSessionRegistryShape | undefined;

const make = Effect.acquireRelease(
  makeWithOptions().pipe(
    Effect.tap((registry) =>
      Effect.sync(() => {
        activeMcpSessionRegistry = registry;
      }),
    ),
  ),
  (registry) =>
    Effect.sync(() => {
      if (activeMcpSessionRegistry === registry) {
        activeMcpSessionRegistry = undefined;
      }
    }),
);

export const layer = Layer.effect(McpSessionRegistry, make);

/** A workflow run's own vault capability: good only while host custody lists the run live. */
export const actasVaultRunToken = (runThreadId: string, brokerToken: string): string =>
  runThreadId +
  "." +
  createHmac("sha256", brokerToken)
    .update("actas-vault-run:" + runThreadId)
    .digest("base64url");

/** The server's fill-only vault capability for a thread: the broker takes it for card fields alone. */
export const actasVaultFillToken = (threadId: string, brokerToken: string): string =>
  threadId +
  "." +
  createHmac("sha256", brokerToken)
    .update("actas-vault-fill:" + threadId)
    .digest("base64url");

/** The fill capability a session with the ActAs vault gets, or none when custody has no vault. */
export const actasVaultFill = (
  threadId: string,
  custody: { readonly vaultUrl?: string; readonly token: string } | undefined,
): { url: string; token: string } | undefined =>
  custody?.vaultUrl && custody.token
    ? { url: custody.vaultUrl, token: actasVaultFillToken(threadId, custody.token) }
    : undefined;

/**
 * Stores an issued session and, when it has the ActAs vault, the thread's fill-only
 * capability derived from the current broker token (so it follows a rotation).
 */
export const storeMcpProviderSession = (
  config: McpProviderSession.McpProviderSessionConfig,
  custody: { readonly vaultUrl?: string; readonly token: string } | undefined,
): void => {
  McpProviderSession.setMcpProviderSession(config);
  McpProviderSession.setActAsVaultFill(
    config.threadId,
    config.actasVault
      ? actasVaultFill(
          // A workflow run fills as itself (custody maps it to its workflow), never as its character.
          agentRunWorkflow(config.threadId) !== undefined ? config.threadId : (config.seatThreadId ?? config.threadId),
          custody,
        )
      : undefined,
  );
};

export const issueActiveMcpCredential = (
  request: McpCredentialRequest,
): Effect.Effect<McpIssuedCredential | undefined> =>
  activeMcpSessionRegistry
    ? activeMcpSessionRegistry
        .revokeThread(request.threadId)
        .pipe(Effect.andThen(activeMcpSessionRegistry.issue(request)))
    : Effect.sync((): McpIssuedCredential | undefined => undefined);

/**
 * Refreshes the liveness of a thread's MCP credential. Called on every provider
 * turn so an active session is never mistaken for an abandoned one.
 */
export const touchActiveMcpThread = (threadId: ThreadId): Effect.Effect<void> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.touch(threadId) : Effect.void;

export const revokeActiveMcpThread = (threadId: ThreadId): Effect.Effect<void> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.revokeThread(threadId) : Effect.void;

export const revokeAllActiveMcpCredentials = (): Effect.Effect<void> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.revokeAll : Effect.void;

/** Exposed for tests. */
export const __testing = {
  make: makeWithOptions,
};
