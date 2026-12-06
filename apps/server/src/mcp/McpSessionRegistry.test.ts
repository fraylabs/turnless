import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/unstable/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpProviderSession from "./McpProviderSession.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { clearAgentRunSeat, setAgentRunSeat, setAgentRunWorkflow } from "./agentRunSeats.ts";

const environmentId = EnvironmentId.make("environment-1");
const makeFakeHttpServer = (hostname: string, port = 43123) =>
  HttpServer.HttpServer.of({
    address: { _tag: "TcpAddress", hostname, port },
    serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
  });
const fakeHttpServer = makeFakeHttpServer("127.0.0.1");
const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(environmentId),
  getDescriptor: Effect.die("unused"),
});

const makeRegistry = (now: () => number, httpServer = fakeHttpServer) =>
  McpSessionRegistry.__testing
    .make({
      now,
      livenessWindowMs: 100,
    })
    .pipe(
      Effect.provideService(HttpServer.HttpServer, httpServer),
      Effect.provideService(ServerEnvironment.ServerEnvironment, fakeEnvironment),
      Effect.provide(NodeServices.layer),
    );

it.effect("stores only a token hash, resolves the bearer token, and revokes by thread", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const threadId = ThreadId.make("thread-1");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    expect(issued.config.endpoint).toBe("http://127.0.0.1:43123/mcp");
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    expect(token.length).toBeGreaterThan(20);

    const resolved = yield* registry.resolve(token);
    expect(resolved?.threadId).toBe(threadId);

    yield* registry.revokeThread(threadId);
    expect(yield* registry.resolve(token)).toBeUndefined();

    timestamp += 2_000;
  }),
);

it.effect("builds MCP endpoints from the bound server host", () =>
  Effect.gen(function* () {
    const cases = [
      ["100.64.0.40", "http://100.64.0.40:43123/mcp"],
      ["0.0.0.0", "http://127.0.0.1:43123/mcp"],
      ["localhost", "http://localhost:43123/mcp"],
      ["127.0.0.1", "http://127.0.0.1:43123/mcp"],
    ] as const;

    for (const [hostname, expectedEndpoint] of cases) {
      const registry = yield* makeRegistry(() => 1_000, makeFakeHttpServer(hostname));
      const issued = yield* registry.issue({
        threadId: ThreadId.make(`thread-${hostname}`),
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      expect(issued.config.endpoint).toBe(expectedEndpoint);
    }
  }),
);

it.effect("expires credentials once their session stops showing signs of life", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const issued = yield* registry.issue({
      threadId: ThreadId.make("thread-2"),
      providerInstanceId: ProviderInstanceId.make("claude"),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    timestamp += 101;
    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

it.effect("keeps a credential alive across turns that never touch an MCP tool", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const threadId = ThreadId.make("thread-3");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("claude"),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");

    // Well past the liveness window in total, but each turn reports in before
    // it lapses — this is the long-session case that used to lose the toolkit.
    for (let turn = 0; turn < 10; turn += 1) {
      timestamp += 99;
      yield* registry.touch(threadId);
    }

    expect((yield* registry.resolve(token))?.threadId).toBe(threadId);
  }),
);

it.effect("credential lookups cannot extend the provider liveness window", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const threadId = ThreadId.make("lookup-only");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    for (timestamp = 1_010; timestamp <= 1_100; timestamp += 10) {
      expect((yield* registry.resolve(token))?.threadId).toBe(threadId);
    }
    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

it.effect("a provider heartbeat cannot revive an already expired credential", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const threadId = ThreadId.make("expired-heartbeat");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    timestamp = 1_101;
    yield* registry.touch(threadId);
    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

it.effect("does not keep credentials of other threads alive", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const issued = yield* registry.issue({
      threadId: ThreadId.make("thread-4"),
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");

    timestamp += 99;
    yield* registry.touch(ThreadId.make("thread-unrelated"));
    timestamp += 2;

    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

it.effect("renews the exact admitted credential while leaving other credentials unchanged", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const first = yield* registry.issue({
      threadId: ThreadId.make("admitted"),
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const other = yield* registry.issue({
      threadId: ThreadId.make("other"),
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const token = first.config.authorizationHeader.replace(/^Bearer\s+/, "");
    timestamp = 1_090;
    yield* registry.renewAuthorized(token, first.config.providerSessionId);
    timestamp = 1_101;
    expect((yield* registry.resolve(token))?.threadId).toBe("admitted");
    expect(
      yield* registry.resolve(other.config.authorizationHeader.replace(/^Bearer\s+/, "")),
    ).toBeUndefined();
  }),
);

it.effect("an admitted long call can report liveness without reviving a revoked credential", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const issued = yield* registry.issue({
      threadId: ThreadId.make("long-call"),
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    timestamp = 1_090;
    const scope = yield* registry.resolve(token);
    expect(scope).toBeDefined();
    timestamp = 2_000;
    yield* registry.renewAuthorized(token, issued.config.providerSessionId);
    expect((yield* registry.resolve(token))?.threadId).toBe("long-call");
    yield* registry.revokeThread(ThreadId.make("long-call"));
    yield* registry.renewAuthorized(token, issued.config.providerSessionId);
    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

it.effect("a different provider-session receipt cannot renew a credential", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const issued = yield* registry.issue({
      threadId: ThreadId.make("receipt-bound"),
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    timestamp = 1_090;
    yield* registry.renewAuthorized(token, "different-provider-session");
    timestamp = 1_101;
    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

it.effect("issues a valid Board token without preview capability when browser access is off", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1000);
    const issued = yield* registry.issue({
      threadId: ThreadId.make("board-only"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      previewEnabled: false,
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    const resolved = yield* registry.resolve(token);
    expect(resolved?.threadId).toBe("board-only");
    expect(resolved?.capabilities.has("preview")).toBe(false);
  }),
);

// The same vector is pinned in apps/desktop ActAsCustody.perSeat.test.ts, against what custody accepts.
it("derives the fill capability custody accepts, only when custody has a vault", () => {
  const fill = "vector-thread.Ghd-ew2O2fObU2qpiJxiLwoquShwwRE754GRT1Nuleg";
  expect(McpSessionRegistry.actasVaultFillToken("vector-thread", "vector-broker-token")).toBe(fill);
  expect(
    McpSessionRegistry.actasVaultFill("vector-thread", {
      vaultUrl: "http://127.0.0.1:1/vault",
      token: "vector-broker-token",
    }),
  ).toEqual({ url: "http://127.0.0.1:1/vault", token: fill });
  expect(McpSessionRegistry.actasVaultFill("vector-thread", { token: "vector-broker-token" })).toBeUndefined();
  expect(McpSessionRegistry.actasVaultFill("vector-thread", undefined)).toBeUndefined();
});

it("stores a vault session's fill capability with the session, and drops it without a vault", () => {
  const custody = { vaultUrl: "http://127.0.0.1:1/vault", token: "vector-broker-token" };
  const config = {
    environmentId,
    threadId: ThreadId.make("vector-thread"),
    providerSessionId: "session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
    endpoint: "http://127.0.0.1:43123/mcp",
    authorizationHeader: "Bearer session-token",
    actasVault: { url: custody.vaultUrl, token: "seat-vault-token" },
  };
  McpSessionRegistry.storeMcpProviderSession(config, custody);
  expect(McpProviderSession.readMcpProviderSession(config.threadId)).toBe(config);
  expect(McpProviderSession.readActAsVaultFill(config.threadId)).toEqual(
    McpSessionRegistry.actasVaultFill(config.threadId, custody),
  );
  const { actasVault: _, ...plain } = config;
  McpSessionRegistry.storeMcpProviderSession({ ...plain, providerSessionId: "session-2" }, custody);
  expect(McpProviderSession.readActAsVaultFill(config.threadId)).toBeUndefined();
  McpProviderSession.clearMcpProviderSession(config.threadId);
});

it.effect("an agent.run thread calls as its character, with the character's vault, only while its run is live", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const seat = ThreadId.make("character-seat");
    const run = ThreadId.make("agent-run-1");
    const custody = { vaultUrl: "http://127.0.0.1:1/vault", token: "vector-broker-token" };
    const actasVault = { url: custody.vaultUrl, brokerToken: custody.token };
    setAgentRunSeat(run, seat);
    for (const provider of ["codex", "claudeAgent"]) {
      const issued = yield* registry.issue({
        threadId: run,
        providerInstanceId: ProviderInstanceId.make(provider),
        actasVault,
      });
      const ownIssued = yield* registry.issue({
        threadId: seat,
        providerInstanceId: ProviderInstanceId.make(provider),
        actasVault,
      });
      // The vault capability is minted for the character: the same access it has.
      expect(issued.config.seatThreadId).toBe(seat);
      expect(issued.config.actasVault?.token).toBe(ownIssued.config.actasVault?.token);
      const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
      expect(yield* registry.resolve(token)).toMatchObject({ threadId: seat, agentRunThreadId: run });
      McpSessionRegistry.storeMcpProviderSession(issued.config, custody);
      expect(McpProviderSession.readActAsVaultFill(run)).toEqual(
        McpSessionRegistry.actasVaultFill(seat, custody),
      );
      expect(McpProviderSession.readSeatActAsVault(seat)).toEqual(issued.config.actasVault);
      McpProviderSession.clearMcpProviderSession(run);
    }
    const token = (yield* registry.issue({
      threadId: run,
      providerInstanceId: ProviderInstanceId.make("codex"),
    })).config.authorizationHeader.replace(/^Bearer\s+/, "");
    // Once the run ends, its credential reaches nothing.
    clearAgentRunSeat(run);
    expect(yield* registry.resolve(token)).toBeUndefined();
    // A run thread nobody mapped (after a restart) gets no vault and no access.
    const orphan = yield* registry.issue({
      threadId: ThreadId.make("agent-run-orphan"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      actasVault,
    });
    expect(orphan.config.actasVault).toBeUndefined();
    expect(
      yield* registry.resolve(orphan.config.authorizationHeader.replace(/^Bearer\s+/, "")),
    ).toBeUndefined();
  }),
);

it.effect("a workflow's run is never minted its character's vault or fill capability", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const seat = ThreadId.make("character-seat-wf");
    const run = ThreadId.make("agent-run-wf-1");
    const custody = { vaultUrl: "http://127.0.0.1:1/vault", token: "vector-broker-token" };
    const actasVault = { url: custody.vaultUrl, brokerToken: custody.token };
    setAgentRunSeat(run, seat);
    setAgentRunWorkflow(run, "wf-mac-release", "2026-12-05T00:00:00.000Z");
    try {
      const issued = yield* registry.issue({ threadId: run, providerInstanceId: ProviderInstanceId.make("claudeAgent"), actasVault });
      const own = yield* registry.issue({ threadId: seat, providerInstanceId: ProviderInstanceId.make("claudeAgent"), actasVault });
      expect(issued.config.actasVault?.token).toBeDefined();
      expect(issued.config.actasVault?.token).not.toBe(own.config.actasVault?.token);
      expect(issued.config.actasVault?.token.startsWith(seat)).toBe(false);
      McpSessionRegistry.storeMcpProviderSession(issued.config, custody);
      expect(McpProviderSession.readActAsVaultFill(run)).not.toEqual(McpSessionRegistry.actasVaultFill(seat, custody));
      // The seat never borrows the workflow run's capability.
      expect(McpProviderSession.readSeatActAsVault(seat)).toBeUndefined();
    } finally {
      McpProviderSession.clearMcpProviderSession(run);
      clearAgentRunSeat(run);
    }
  }),
);
