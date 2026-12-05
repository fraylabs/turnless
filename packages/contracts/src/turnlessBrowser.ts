// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";

/**
 * The Browser page's read of the company's agent browser (`turnless.browser.tabs`)
 * and its controls. The feed is
 * kept in the server's memory and dropped when the browser quits. It carries no
 * page text, titles, field values, URL queries or fragments, or key bytes.
 */

/** One history event: what happened, with an origin, field kind or vault path at most. */
export const TurnlessBrowserEvent = Schema.Struct({
  at: Schema.String,
  kind: Schema.Literals([
    "opened",
    "popup_as_tab",
    "origin_blocked",
    "fill_done",
    "key_capture_armed",
    "key_saved",
    "link_opened",
    "session_restored",
    "session_saved",
  ]),
  detail: Schema.optionalKey(Schema.String),
});
export type TurnlessBrowserEvent = typeof TurnlessBrowserEvent.Type;

/** A masked picture of the tab: a JPEG data URL, taken only while the window showed the tab. */
export const TurnlessBrowserThumbnail = Schema.Struct({
  data: Schema.String,
  width: NonNegativeInt,
  height: NonNegativeInt,
  at: Schema.String,
});
export type TurnlessBrowserThumbnail = typeof TurnlessBrowserThumbnail.Type;

/** One seat's site in the company browser: its tabs, shown as one item. */
export const TurnlessBrowserTab = Schema.Struct({
  /** The seat's native thread ID. */
  seat: Schema.String,
  site: Schema.String,
  /** The site's newest tab: origin and path only. */
  origin: Schema.NullOr(Schema.String),
  path: Schema.NullOr(Schema.String),
  tabs: NonNegativeInt,
  /** working: an agent step in the last 60 s. */
  state: Schema.Literals(["working", "idle"]),
  openedAt: Schema.NullOr(Schema.String),
  lastStepAt: Schema.NullOr(Schema.String),
  allowedOrigins: Schema.Array(Schema.String),
  events: Schema.Array(TurnlessBrowserEvent),
  thumbnail: Schema.NullOr(TurnlessBrowserThumbnail),
  /**
   * shown: the thumbnail is current. not_on_screen: the window shows another tab, so
   * the last one (if any) is kept. unavailable: the mask couldn't be checked, so no
   * picture at all.
   */
  view: Schema.Literals(["shown", "not_on_screen", "unavailable", "off"]),
});
export type TurnlessBrowserTab = typeof TurnlessBrowserTab.Type;

export const TurnlessBrowserFeed = Schema.Struct({
  /** False when this build bundles no agent browser. */
  available: Schema.Boolean,
  owner: Schema.optionalKey(
    Schema.Struct({
      available: Schema.Boolean,
      held: Schema.Boolean,
      handBackFailed: Schema.optionalKey(Schema.Boolean),
      handoffPages: Schema.Array(Schema.Struct({ origin: Schema.String, path: Schema.String })),
    }),
  ),
  tabs: Schema.Array(TurnlessBrowserTab),
  closedToday: Schema.Struct({
    tabs: NonNegativeInt,
    keysSaved: NonNegativeInt,
    /** Always 0: no browser step ever returns a password to an agent. */
    passwordsShown: NonNegativeInt,
  }),
});
export type TurnlessBrowserFeed = typeof TurnlessBrowserFeed.Type;

const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

export const TurnlessBrowserFeedInput = Schema.Struct({
  companyId: Id,
  /** none for the sidebar count; small for the Browser page; large for one tab's page. */
  thumbnails: Schema.Literals(["none", "small", "large"]),
  /** With large: the one tab to picture. */
  focus: Schema.optionalKey(Schema.Struct({ seat: Id, site: Id })),
});
export type TurnlessBrowserFeedInput = typeof TurnlessBrowserFeedInput.Type;

export const TurnlessBrowserCloseInput = Schema.Struct({ companyId: Id, seat: Id, site: Id });
export type TurnlessBrowserCloseInput = typeof TurnlessBrowserCloseInput.Type;

export const TurnlessBrowserCloseResult = Schema.Struct({ closedTabs: NonNegativeInt });
export type TurnlessBrowserCloseResult = typeof TurnlessBrowserCloseResult.Type;

export const TurnlessBrowserOwnerInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("take-over"), companyId: Id, seat: Id, site: Id }),
  Schema.Struct({ action: Schema.Literal("hand-back") }),
  Schema.Struct({
    action: Schema.Literal("open-preview"),
    companyId: Id,
    url: Schema.String.check(Schema.isMaxLength(8192)),
  }),
]);
export type TurnlessBrowserOwnerInput = typeof TurnlessBrowserOwnerInput.Type;

export const TurnlessBrowserOwnerResult = Schema.Struct({
  page: Schema.optionalKey(Schema.Struct({ seat: Id, site: Id })),
});

export class TurnlessBrowserError extends Schema.TaggedErrorClass<TurnlessBrowserError>()(
  "TurnlessBrowserError",
  { message: Schema.String },
) {}
