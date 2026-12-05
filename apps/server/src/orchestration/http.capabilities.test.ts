import {
  AuthAccessWriteScope,
  type AuthEnvironmentScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  EnvironmentOrchestrationHttpApi,
  ProviderInstanceId,
  ProjectId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ProviderCommandReactor } from "./Services/ProviderCommandReactor.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import * as HttpRouter from "effect/unstable/http/HttpRouter";
import * as HttpServer from "effect/unstable/http/HttpServer";
import * as HttpApi from "effect/unstable/httpapi/HttpApi";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { environmentAuthenticatedAuthLayer } from "../auth/http.ts";
import { orchestrationHttpApiLayer } from "./http.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";

class CapabilitiesApi extends HttpApi.make("environment").add(EnvironmentOrchestrationHttpApi) {}

const authenticatedSession = (scopes: ReadonlyArray<AuthEnvironmentScope>) => ({
  sessionId: AuthSessionId.make("http-capabilities-test"),
  subject: "http-capabilities-test",
  method: "bearer-access-token" as const,
  scopes,
});

const authenticateHttpRequest: EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"] =
  (request) =>
    Effect.succeed(
      authenticatedSession(
        request.headers.authorization === "Bearer orchestration-reader"
          ? [AuthOrchestrationReadScope]
          : request.headers.authorization === "Bearer orchestration-operator"
            ? [AuthOrchestrationOperateScope]
            : request.headers.authorization === "Bearer administrator"
              ? [AuthAccessWriteScope]
              : [],
      ),
    );

const auth = EnvironmentAuth.EnvironmentAuth.of({
  authenticateHttpRequest,
} as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);

const makeApiLayer = (
  query: Partial<ProjectionSnapshotQuery["Service"]> = {},
  provider?: Partial<ProviderService["Service"]>,
  engine: Partial<OrchestrationEngineService["Service"]> = {},
  reactor?: Partial<ProviderCommandReactor["Service"]>,
) =>
  HttpApiBuilder.layer(CapabilitiesApi).pipe(
    Layer.provide(orchestrationHttpApiLayer),
    Layer.provide(environmentAuthenticatedAuthLayer),
    Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
    Layer.provide(
      Layer.succeed(
        ProjectionSnapshotQuery,
        ProjectionSnapshotQuery.of(query as ProjectionSnapshotQuery["Service"]),
      ),
    ),
    Layer.provide(
      Layer.succeed(
        OrchestrationEngineService,
        OrchestrationEngineService.of(engine as OrchestrationEngineService["Service"]),
      ),
    ),
    Layer.provide(
      provider
        ? Layer.succeed(ProviderService, provider as ProviderService["Service"])
        : Layer.empty,
    ),
    Layer.provide(
      reactor
        ? Layer.succeed(ProviderCommandReactor, reactor as ProviderCommandReactor["Service"])
        : Layer.empty,
    ),
    Layer.provide(HttpServer.layerServices),
  );

it("encodes project-bound Board admission for an authenticated orchestration reader", async () => {
  const { handler, dispose } = HttpRouter.toWebHandler(makeApiLayer(), { disableLogger: true });
  const handleCapabilities = handler as (request: Request) => Promise<Response>;
  try {
    const forbidden = await handleCapabilities(
      new Request("http://localhost/api/orchestration/capabilities", {
        headers: { authorization: "Bearer authenticated-without-read-scope" },
      }),
    );
    expect(forbidden.status).toBe(403);

    const response = await handleCapabilities(
      new Request("http://localhost/api/orchestration/capabilities", {
        headers: { authorization: "Bearer orchestration-reader" },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");

    const body: unknown = await response.json();
    expect(body).toMatchObject({
      boardProjectAdmission: 1,
      boardToolAdmission: 1,
    });
  } finally {
    await dispose();
  }
});

it("reports exact configured versus verified tool readiness and rejects missing scope", async () => {
  const inspected: string[] = [];
  const layer = makeApiLayer(
    {
      getThreadShellById: (id) =>
        Effect.succeed(
          id === "missing"
            ? Option.none()
            : Option.some({
                id,
                projectId: ProjectId.make(id === "missing-project" ? "missing-project" : "project"),
                archivedAt: null,
                modelSelection: { instanceId: ProviderInstanceId.make("instance"), model: "test" },
                session:
                  id === "disallowed-session"
                    ? {
                        status: "ready",
                        providerInstanceId: ProviderInstanceId.make("session-denied"),
                      }
                    : id === "allowed-session"
                      ? {
                          status: "ready",
                          providerInstanceId: ProviderInstanceId.make("session-allowed"),
                        }
                      : null,
              } as never),
        ),
      getProjectShellById: (id) =>
        Effect.succeed(
          id === "missing-project"
            ? Option.none()
            : Option.some({
                id,
                allowedProviderInstanceIds: [
                  ProviderInstanceId.make("instance"),
                  ProviderInstanceId.make("session-allowed"),
                ],
              } as never),
        ),
    },
    {
      getTurnlessToolReadiness: (id, instance) => {
        inspected.push(id);
        expect(instance).toBe(id === "allowed-session" ? "session-allowed" : "instance");
        if (id === "cold") return Effect.succeed({ state: "configured" as const });
        if (id === "ready") return Effect.succeed({ state: "verified" as const });
        if (id === "allowed-session") return Effect.succeed({ state: "verified" as const });
        return Effect.succeed({ state: "unavailable" as const, reason: "tool-missing" });
      },
    },
  );
  const { handler, dispose } = HttpRouter.toWebHandler(layer, { disableLogger: true });
  const handle = handler as (request: Request) => Promise<Response>;
  const request = (ids: string[], authorized = true) =>
    new Request("http://localhost/api/orchestration/tool-readiness", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: authorized ? "Bearer orchestration-reader" : "Bearer no-scope",
      },
      body: JSON.stringify({ threadIds: ids }),
    });
  try {
    expect((await handle(request(["ready"], false))).status).toBe(403);
    expect(inspected).toEqual([]);
    const response = await handle(
      request([
        "cold",
        "ready",
        "absent-tool",
        "allowed-session",
        "disallowed-session",
        "missing-project",
        "missing",
        "ready",
      ]),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      threads: [
        {
          threadId: "cold",
          projectId: "project",
          providerInstanceId: "instance",
          state: "configured",
        },
        {
          threadId: "ready",
          projectId: "project",
          providerInstanceId: "instance",
          state: "verified",
        },
        {
          threadId: "absent-tool",
          projectId: "project",
          providerInstanceId: "instance",
          state: "unavailable",
          reason: "tool-missing",
        },
        {
          threadId: "allowed-session",
          projectId: "project",
          providerInstanceId: "session-allowed",
          state: "verified",
        },
        {
          threadId: "disallowed-session",
          projectId: "project",
          providerInstanceId: "session-denied",
          state: "unavailable",
          reason: "provider-not-allowed",
        },
        {
          threadId: "missing-project",
          projectId: "missing-project",
          providerInstanceId: "instance",
          state: "unavailable",
          reason: "project-unavailable",
        },
        { threadId: "missing", state: "unavailable", reason: "thread-unavailable" },
      ],
    });
    expect(inspected.sort()).toEqual(["absent-tool", "allowed-session", "cold", "ready"]);
    expect((await handle(request(Array.from({ length: 65 }, (_, i) => String(i))))).status).toBe(
      400,
    );
  } finally {
    await dispose();
  }
});

it("requires administrative scope and fails closed if the server cannot prove a safe update drain", async () => {
  const { handler, dispose } = HttpRouter.toWebHandler(makeApiLayer(), { disableLogger: true });
  const handle = handler as (request: Request) => Promise<Response>;
  const request = (bearer: string) =>
    new Request("http://localhost/api/orchestration/desktop-update-drain", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ action: "begin", token: "update-proof" }),
    });
  try {
    expect((await handle(request("orchestration-reader"))).status).toBe(403);
    expect((await handle(request("orchestration-operator"))).status).toBe(403);
    const unsupported = await handle(request("administrator"));
    expect(unsupported.status).toBe(400);
    expect(await unsupported.json()).toMatchObject({
      _tag: "EnvironmentRequestInvalidError",
      reason: "invalid_command",
    });
  } finally {
    await dispose();
  }
});

it("rejects readers and operators before any drain mutation, but permits administrative begin/status/cancel", async () => {
  let barrier = {
    generation: 0,
    paused: false,
    ownerToken: null as string | null,
    lastAdmittedSequence: 0,
    changedAt: "now",
  };
  let reads = 0;
  const { handler, dispose } = HttpRouter.toWebHandler(
    makeApiLayer(
      {},
      { listSessions: () => Effect.succeed([]) },
      {
        readAdmissions: Effect.sync(() => {
          reads++;
          return barrier;
        }),
        pauseAdmissions: (ownerToken) =>
          Effect.sync(() => {
            barrier = { ...barrier, generation: 1, paused: true, ownerToken };
            return barrier;
          }),
        resumeAdmissions: () =>
          Effect.sync(() => {
            barrier = { ...barrier, paused: false, ownerToken: null };
            return barrier;
          }),
      },
      { readMaintenanceWork: Effect.succeed({ parked: 0, drained: true }) },
    ),
    { disableLogger: true },
  );
  const handle = handler as (request: Request) => Promise<Response>;
  const request = (bearer: string, action: string) =>
    new Request("http://localhost/api/orchestration/desktop-update-drain", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ action, token: "update-proof" }),
    });
  try {
    for (const action of ["begin", "status", "cancel"]) {
      for (const bearer of ["orchestration-reader", "orchestration-operator"]) {
        const response = await handle(request(bearer, action));
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ requiredScope: "access:write" });
      }
    }
    expect(reads).toBe(0);
    for (const action of ["begin", "status", "cancel"]) {
      const response = await handle(request("administrator", action));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ activeTurns: 0, generation: 1 });
    }
    expect(barrier.paused).toBe(false);
  } finally {
    await dispose();
  }
});
