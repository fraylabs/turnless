// @effect-diagnostics nodeBuiltinImport:off
// What a held seat (see heldSeat.ts) says to a character on another Board. The new app writes
// <root>/held-seats/<thread id>.outbox/<id>.json; this app sends it once, as that seat, through
// the ordinary message command, and leaves <id>.sent.json or <id>.refused.json beside it.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { heldSeat } from "./heldSeat.ts";

export interface HeldMessage {
  readonly id: string;
  readonly to: string;
  readonly body: string;
  readonly parentId?: string;
  readonly urgency?: "normal" | "now";
}

const fields = new Set(["to", "body", "parentId", "urgency"]);

/** The message in an outbox file. Only one seat, by its full id: never a list or the whole team. */
export function heldMessage(id: string, text: string): HeldMessage {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw Error("expected {to, body, parentId?, urgency?}");
  const unknown = Object.keys(value).find((key) => !fields.has(key));
  if (unknown !== undefined)
    throw Error(`unknown field '${unknown}'; expected {to, body, parentId?, urgency?}`);
  const { to, body, parentId, urgency } = value as Record<string, unknown>;
  if (typeof to !== "string" || typeof body !== "string" || !body.trim())
    throw Error("to (one full seat id) and body are required");
  if (parentId !== undefined && typeof parentId !== "string") throw Error("parentId must be a message id");
  if (urgency !== undefined && urgency !== "normal" && urgency !== "now")
    throw Error("urgency must be normal or now");
  return {
    id,
    to,
    body,
    ...(parentId === undefined ? {} : { parentId }),
    ...(urgency === undefined ? {} : { urgency }),
  };
}

/** Sends what waits in one seat's outbox while it is held; nothing once it is given back. */
export async function sendHeldOutbox(
  root: string | undefined,
  threadId: string,
  /** Whether that full id is a character on another Board. */
  elsewhere: (to: string) => boolean,
  send: (message: HeldMessage) => Promise<string>,
): Promise<{ readonly sent: number; readonly refused: number }> {
  const result = { sent: 0, refused: 0 };
  if (root === undefined || !heldSeat(root, threadId)) return result;
  const folder = NodePath.join(root, "held-seats", `${threadId}.outbox`);
  if (!NodeFS.existsSync(folder)) return result;
  const names = new Set(NodeFS.readdirSync(folder));
  const answer = (id: string, kind: "sent" | "refused", value: unknown) => {
    const path = NodePath.join(folder, `${id}.${kind}.json`);
    NodeFS.writeFileSync(`${path}.part`, `${JSON.stringify(value)}\n`);
    NodeFS.renameSync(`${path}.part`, path);
    result[kind] += 1;
  };
  for (const name of [...names].sort()) {
    const id = /^([A-Za-z0-9-]{1,80})\.json$/.exec(name)?.[1];
    if (id === undefined || names.has(`${id}.sent.json`) || names.has(`${id}.refused.json`)) continue;
    // Read again before each send, so giving the seat back stops the rest.
    if (!heldSeat(root, threadId)) break;
    try {
      const message = heldMessage(id, NodeFS.readFileSync(NodePath.join(folder, name), "utf8"));
      if (!elsewhere(message.to)) throw Error("to must be the full id of a character on another Board");
      answer(id, "sent", { id: await send(message) });
    } catch (error) {
      answer(id, "refused", { error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
