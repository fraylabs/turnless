import {
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
  type EnvironmentInternalError,
  type EnvironmentResourceNotFoundError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { callerTypeFromBoardHttpHeader } from "../observability/CallerType.ts";
import { BoardViewService, type BoardViewFailure } from "./BoardViewService.ts";

type BoardHttpFailure = EnvironmentResourceNotFoundError | EnvironmentInternalError;

const annotateBoardCaller = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  yield* Effect.annotateCurrentSpan(
    "caller.type",
    callerTypeFromBoardHttpHeader(request.headers["x-turnless-caller-type"]),
  );
});

const mapBoardFailure = (error: BoardViewFailure): Effect.Effect<never, BoardHttpFailure> => {
  switch (error.reason) {
    case "not_configured":
    case "message_not_found":
      return failEnvironmentNotFound("board_not_found");
    case "invalid_configuration":
      return failEnvironmentInternal("internal_error", error.cause ?? error);
  }
};

export const boardHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "board",
  Effect.fnUntraced(function* (handlers) {
    const board = yield* BoardViewService;
    return handlers
      .handle(
        "catalog",
        Effect.fn("environment.board.catalog")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* annotateBoardCaller;
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* board.catalog.pipe(Effect.catchTag("BoardViewFailure", mapBoardFailure));
        }),
      )
      .handle(
        "snapshot",
        Effect.fn("environment.board.snapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* annotateBoardCaller;
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const {
            projectId,
            search,
            status,
            agent,
            announcementsOnly,
            includeArchived,
            offset,
            limit,
          } = args.payload;
          return yield* board
            .list({
              ...(projectId === undefined ? {} : { projectId }),
              ...(search === undefined ? {} : { search }),
              ...(status === undefined ? {} : { status }),
              ...(agent === undefined ? {} : { agent }),
              ...(announcementsOnly === undefined
                ? {}
                : { announcementsOnly: announcementsOnly === "true" }),
              ...(includeArchived === undefined
                ? {}
                : { includeArchived: includeArchived === "true" }),
              ...(offset === undefined ? {} : { offset }),
              ...(limit === undefined ? {} : { limit }),
            })
            .pipe(Effect.catchTag("BoardViewFailure", mapBoardFailure));
        }),
      )
      .handle(
        "message",
        Effect.fn("environment.board.message")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* annotateBoardCaller;
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* board
            .detail(args.params.messageId, args.payload.projectId)
            .pipe(Effect.catchTag("BoardViewFailure", mapBoardFailure));
        }),
      );
  }),
);
