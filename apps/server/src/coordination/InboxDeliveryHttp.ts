import { fixInboxDelivery, readInboxDeliveryStatus } from "./InboxDeliveryStatus.ts";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { requireEnvironmentScope, failEnvironmentInternal } from "../auth/http.ts";

/** The health line: delivery status and its Fix. */
export const inboxDeliveryHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "coordinator",
  Effect.fnUntraced(function* (handlers) {
    const failure = () => failEnvironmentInternal("internal_error");
    return handlers
      .handle(
        "getDeliveryStatus",
        Effect.fn(function* () {
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* readInboxDeliveryStatus.pipe(Effect.catchCause(failure));
        }),
      )
      .handle(
        "fixDelivery",
        Effect.fn(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          return yield* fixInboxDelivery(payload.id).pipe(Effect.catchCause(failure));
        }),
      );
  }),
);
