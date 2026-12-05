import type { InboxDeliveryStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ServerRuntimeStartup } from "../serverRuntimeStartup.ts";

export const offInboxDeliveryStatus = (): InboxDeliveryStatus => ({
  state: "off",
  problems: [],
  heartbeat: 0,
});
export const readInboxDeliveryStatus = Effect.gen(function* () {
  const startup = yield* Effect.serviceOption(ServerRuntimeStartup);
  if (Option.isNone(startup)) return offInboxDeliveryStatus();
  return yield* startup.value.getDeliveryStatus;
});
export const fixInboxDelivery = (id: string) =>
  Effect.gen(function* () {
    const startup = yield* Effect.serviceOption(ServerRuntimeStartup);
    if (Option.isNone(startup)) return { fixed: false, message: "Delivery is off" };
    return yield* startup.value.fixDelivery(id);
  });
