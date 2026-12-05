import type { BoardListFilters } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import type { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";

interface BoardConnection {
  readonly prepared: PreparedConnection;
  readonly signer: Option.Option<ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<RemoteEnvironmentAuthorization["Service"]>;
  readonly callerType?: "phone" | "desktop_ui";
}

export const fetchBoardCatalog = Effect.fn("clientRuntime.board.catalog")(function* (
  input: BoardConnection,
) {
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    prepared: input.prepared,
    signer: input.signer,
    ...(input.remoteAuthorization === undefined
      ? {}
      : { remoteAuthorization: input.remoteAuthorization }),
    method: "GET",
    ...(input.callerType === undefined ? {} : { callerType: input.callerType }),
    url: (base) => environmentEndpointUrl(base, "/api/board/catalog"),
    timeoutMs: 10_000,
    request: ({ client, headers }) => client.board.catalog({ headers }),
  });
});

export const fetchBoardSnapshot = Effect.fn("clientRuntime.board.snapshot")(function* (
  input: BoardConnection & { readonly filters?: BoardListFilters },
) {
  const filters = input.filters ?? {};
  const { announcementsOnly, includeArchived, ...wireFilters } = filters;
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    prepared: input.prepared,
    signer: input.signer,
    ...(input.remoteAuthorization === undefined
      ? {}
      : { remoteAuthorization: input.remoteAuthorization }),
    method: "GET",
    ...(input.callerType === undefined ? {} : { callerType: input.callerType }),
    url: (httpBaseUrl) => environmentEndpointUrl(httpBaseUrl, "/api/board/snapshot"),
    timeoutMs: 10_000,
    request: ({ client, headers }) =>
      client.board.snapshot({
        headers,
        payload: {
          ...wireFilters,
          ...(announcementsOnly === undefined
            ? {}
            : { announcementsOnly: String(announcementsOnly) as "true" | "false" }),
          ...(includeArchived === undefined
            ? {}
            : { includeArchived: String(includeArchived) as "true" | "false" }),
        },
      }),
  });
});

export const fetchBoardMessage = Effect.fn("clientRuntime.board.message")(function* (
  input: BoardConnection & { readonly messageId: string; readonly projectId?: string },
) {
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    prepared: input.prepared,
    signer: input.signer,
    ...(input.remoteAuthorization === undefined
      ? {}
      : { remoteAuthorization: input.remoteAuthorization }),
    method: "GET",
    ...(input.callerType === undefined ? {} : { callerType: input.callerType }),
    url: (httpBaseUrl) =>
      environmentEndpointUrl(
        httpBaseUrl,
        `/api/board/messages/${encodeURIComponent(input.messageId)}`,
      ),
    timeoutMs: 10_000,
    request: ({ client, headers }) =>
      client.board.message({
        headers,
        params: { messageId: input.messageId },
        payload: input.projectId === undefined ? {} : { projectId: input.projectId },
      }),
  });
});
