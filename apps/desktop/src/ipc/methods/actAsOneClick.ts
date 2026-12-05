import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { actAsOneClick } from "../../turnless/ActAsOneClick.ts";
import { ACTAS_CONNECT_CHANNEL } from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const connectActAs = makeIpcMethod({
  channel: ACTAS_CONNECT_CHANNEL,
  payload: Schema.Literals(["start", "status", "cancel"]),
  result: Schema.Struct({
    state: Schema.Literals(["disconnected", "awaiting-consent", "connecting", "connected", "cancelled", "failed", "uncertain"]),
    message: Schema.String,
    userCode: Schema.optional(Schema.String),
    verificationUri: Schema.optional(Schema.String),
  }),
  handler: action => Effect.promise(() => actAsOneClick(action)),
});
