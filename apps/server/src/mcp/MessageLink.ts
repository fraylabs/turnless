import { TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * Deployment configuration beside the Board mapping. Messages now reach every seat on
 * every Board (see `crossBoardRoute`); this file keeps the names and titles two seats
 * already go by across, and it still pairs the seats whose meetings relay. Absent is fine.
 */
export const MESSAGE_LINK_FILE = "message-link.json";

const LinkSeat = Schema.Struct({
  threadId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  alias: TrimmedNonEmptyString,
});
export type LinkSeat = typeof LinkSeat.Type;

export const MessageLinkConfig = Schema.Struct({
  version: Schema.Literal(1),
  seats: Schema.Tuple([LinkSeat, LinkSeat]),
});
export type MessageLinkConfig = typeof MessageLinkConfig.Type;

export const linkName = (config: MessageLinkConfig) =>
  config.seats.map((seat) => seat.alias).join("+");

/** The id a seat goes by on the other Board: its alias, apart from that Board's own names. */
export const linkStandIn = (seat: LinkSeat) => `turnless-link:${seat.alias}`;

/** The link name of a message between Boards that no configured pair started. */
export const BOARDS_LINK = "boards";

/** The id a seat goes by on another Board: its configured alias, else its own thread id. */
export const seatStandIn = (threadId: string, config: MessageLinkConfig | undefined) => {
  const configured = config?.seats.find((seat) => seat.threadId === threadId);
  return configured ? linkStandIn(configured) : `turnless-link:${threadId}`;
};

/** A character on another Board, as a sender there sees it. */
export interface BoardSeat {
  readonly id: string;
  readonly title: string;
  readonly side: string;
  readonly projectId: string;
  readonly database: string;
  readonly standIn: string;
  /** Its aliases there, plus any configured link alias: the names it answers to. */
  readonly names: ReadonlyArray<string>;
}

/** A character on the sender's own Board. */
export interface LocalSeat {
  readonly id: string;
  readonly title: string;
  readonly names: ReadonlyArray<string>;
}

/**
 * Where a message goes when Boards meet: across to one seat on another Board, "local"
 * as usual, or a refusal. A full id (or stand-in) always works; a name that more than
 * one seat goes by, on either side, is refused rather than guessed.
 */
export function crossBoardRoute<S extends BoardSeat>(
  others: ReadonlyArray<S>,
  local: ReadonlyArray<LocalSeat>,
  ownSide: string,
  to: unknown,
  complete: boolean,
): "local" | { readonly seat: S } | { readonly refused: string } {
  const one = (name: string): "local" | { readonly seat: S } | { readonly refused: string } => {
    if (name === "team" || name === "everyone") return "local";
    const exact = others.find((seat) => seat.id === name || seat.standIn === name);
    if (exact) return { seat: exact };
    if (local.some((seat) => seat.id === name)) return "local";
    if (!complete)
      return {
        refused: "Message refused: another Board's roster is unavailable; use a full seat id.",
      };
    const there = others.filter((seat) => seat.names.includes(name));
    if (there.length === 0) return "local";
    const here = local.filter((seat) => seat.names.includes(name));
    if (there.length + here.length > 1)
      return {
        refused: `Message refused: '${name}' is more than one character (${[
          ...here.map((seat) => `${seat.title} on ${ownSide}: ${seat.id}`),
          ...there.map((seat) => `${seat.title} on ${seat.side}: ${seat.id}`),
        ].join("; ")}); use its full id`,
      };
    return { seat: there[0]! };
  };
  if (Array.isArray(to)) {
    for (const name of to) {
      if (typeof name !== "string") continue;
      const route = one(name);
      if (route === "local") continue;
      return "refused" in route
        ? route
        : { refused: `Message refused: send to '${name}' on its own, not in a list` };
    }
    return "local";
  }
  return typeof to === "string" ? one(to) : "local";
}
