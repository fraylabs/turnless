import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import { BearerConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import { makeEnvironmentHttpApiClient, remoteHttpClientLayer } from "../rpc/http.ts";
import { fetchBoardMessage, fetchBoardSnapshot } from "./boardHttp.ts";

const environmentId = EnvironmentId.make("board-http-test");
const prepared: PreparedConnection = {
  environmentId,
  label: "Test",
  httpBaseUrl: "https://host.example",
  socketUrl: "wss://host.example/ws",
  httpAuthorization: { _tag: "Bearer", token: "synthetic-session" },
  target: new BearerConnectionTarget({ environmentId, label: "Test", connectionId: "synthetic" }),
};
const unusedRequest: typeof fetch = async () => Response.json({});

describe("authenticated read-only Board client", () => {
  it.effect("exposes only Board reads in the generated HTTP client", () =>
    Effect.gen(function* () {
      const client = yield* makeEnvironmentHttpApiClient("https://host.example");
      expect(Object.keys(client.board).sort()).toEqual(["catalog", "message", "snapshot"]);
    }).pipe(Effect.provide(remoteHttpClientLayer(unusedRequest))),
  );

  it.effect("surfaces revoked access after one request", () =>
    Effect.gen(function* () {
      let count = 0;
      const request: typeof fetch = async () => {
        count++;
        return new Response(null, { status: 401 });
      };
      const result = yield* fetchBoardSnapshot({ prepared, signer: Option.none() }).pipe(
        Effect.provide(remoteHttpClientLayer(request)),
        Effect.exit,
      );
      expect(Exit.isFailure(result)).toBe(true);
      expect(count).toBe(1);
    }),
  );

  it.effect("uses the existing cookie session path and surfaces unauthenticated access", () =>
    Effect.gen(function* () {
      const calls: Array<{ authorization: string | null; credentials: RequestCredentials | null }> =
        [];
      const request: typeof fetch = async (_input, init) => {
        calls.push({
          authorization: new Headers(init?.headers).get("authorization"),
          credentials: init?.credentials ?? null,
        });
        return new Response(null, { status: 401 });
      };
      const result = yield* fetchBoardSnapshot({
        prepared: { ...prepared, httpAuthorization: null },
        signer: Option.none(),
      }).pipe(Effect.provide(remoteHttpClientLayer(request)), Effect.exit);
      expect(Exit.isFailure(result)).toBe(true);
      expect(calls).toEqual([{ authorization: null, credentials: "include" }]);
    }),
  );

  it.effect("reads the prepared host with header auth and exact list filters", () =>
    Effect.gen(function* () {
      const calls: Array<{ url: string; headers: Headers; method: string }> = [];
      const request: typeof fetch = async (input, init) => {
        calls.push({
          url: String(input),
          headers: new Headers(init?.headers),
          method: init?.method ?? "GET",
        });
        return Response.json({ total: 0, posts: [], people: [] });
      };
      const result = yield* fetchBoardSnapshot({
        prepared,
        signer: Option.none(),
        callerType: "phone",
        filters: {
          projectId: "project/one",
          search: "work",
          status: "in_progress",
          agent: "builder",
          announcementsOnly: false,
          includeArchived: true,
          offset: 10,
          limit: 20,
        },
      }).pipe(Effect.provide(remoteHttpClientLayer(request)));
      expect(result.total).toBe(0);
      expect(calls).toHaveLength(1);
      const url = new URL(calls[0]?.url ?? "");
      expect(url.origin + url.pathname).toBe("https://host.example/api/board/snapshot");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        projectId: "project/one",
        search: "work",
        status: "in_progress",
        agent: "builder",
        announcementsOnly: "false",
        includeArchived: "true",
        offset: "10",
        limit: "20",
      });
      expect(calls[0]?.headers.get("authorization")).toBe("Bearer synthetic-session");
      expect(calls[0]?.headers.get("x-turnless-caller-type")).toBe("phone");
      expect(calls[0]?.method).toBe("GET");
      expect(url.searchParams.has("token")).toBe(false);
    }),
  );

  it.effect("encodes message IDs into the path and never sends a mutation", () =>
    Effect.gen(function* () {
      const calls: Array<{ url: string; method: string }> = [];
      const request: typeof fetch = async (input, init) => {
        calls.push({ url: String(input), method: init?.method ?? "GET" });
        return Response.json({
          message: {
            id: "message/one",
            title: "Work",
            body: "Read only",
            author: "operator",
            recipients: [],
            requestOwner: null,
            requestStatus: "open",
            updatedAt: "2026-09-16T00:00:00.000Z",
            revision: 1,
            parentId: null,
            kind: "post",
            archived: false,
            createdAt: "2026-09-16T00:00:00.000Z",
            deferredUntil: null,
            delivery: [],
          },
          replies: [],
        });
      };
      const result = yield* fetchBoardMessage({
        prepared,
        signer: Option.none(),
        messageId: "message/one",
      }).pipe(Effect.provide(remoteHttpClientLayer(request)));
      expect(result.message.body).toBe("Read only");
      expect(calls).toEqual([
        { url: "https://host.example/api/board/messages/message%2Fone", method: "GET" },
      ]);
    }),
  );
});
