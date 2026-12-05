import type {
  TurnlessBrowserEvent,
  TurnlessBrowserFeed,
  TurnlessBrowserTab,
} from "@t3tools/contracts";

/** The seat facts an open page's live view shows, from the team snapshot. */
export interface BrowserSeat {
  readonly id: string;
  readonly name: string;
  readonly current: { readonly title: string } | null;
}

export interface BrowserSeatGroup {
  readonly seat: string;
  readonly name: string;
  readonly tabs: ReadonlyArray<TurnlessBrowserTab>;
}

/**
 * Every open page grouped by seat: seats by name, each seat's sites by name. A seat with
 * no row (a former seat or a one-off hire) is still listed, as "Former seat".
 */
export function groupBySeat(
  tabs: ReadonlyArray<TurnlessBrowserTab>,
  seats: ReadonlyArray<BrowserSeat>,
): BrowserSeatGroup[] {
  const known = new Map(seats.map((seat) => [seat.id, seat]));
  const groups = new Map<string, TurnlessBrowserTab[]>();
  for (const tab of tabs) groups.set(tab.seat, [...(groups.get(tab.seat) ?? []), tab]);
  return [...groups]
    .map(([seat, seatTabs]) => ({
      seat,
      name: known.get(seat)?.name || "Former seat",
      tabs: seatTabs.toSorted((a, b) => a.site.localeCompare(b.site)),
    }))
    .toSorted((a, b) => a.name.localeCompare(b.name) || a.seat.localeCompare(b.seat));
}

/** The site a seat's globe opens: its first open site by name, or null when it has none. */
export function seatFirstSite(feed: TurnlessBrowserFeed | undefined, seat: string): string | null {
  const sites = (feed?.tabs ?? [])
    .filter((tab) => tab.seat === seat)
    .map((tab) => tab.site)
    .toSorted();
  return sites[0] ?? null;
}

/**
 * Where the old Browser address goes: the first open page's live view (by seat, then
 * site), or the Inbox when nothing is open. Never an empty page.
 */
export function browserLanding(
  feed: TurnlessBrowserFeed | undefined,
):
  | { readonly to: "/browser/$seat/$site"; readonly seat: string; readonly site: string }
  | { readonly to: "/inbox" } {
  const first = (feed?.tabs ?? []).toSorted(
    (a, b) => a.seat.localeCompare(b.seat) || a.site.localeCompare(b.site),
  )[0];
  return first
    ? { to: "/browser/$seat/$site", seat: first.seat, site: first.site }
    : { to: "/inbox" };
}

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

export function closedTodayLine(closed: TurnlessBrowserFeed["closedToday"]): string {
  return `Closed today: ${plural(closed.tabs, "tab")} · ${plural(closed.keysSaved, "key")} saved · ${plural(closed.passwordsShown, "password")} shown`;
}

/** Where the tab is, as one short line: host and path, never a query. */
export function tabWhere(tab: Pick<TurnlessBrowserTab, "origin" | "path">): string {
  if (!tab.origin) return "Not on a web page";
  const host = tab.origin.replace(/^https?:\/\//, "");
  return tab.path && tab.path !== "/" ? `${host}${tab.path}` : host;
}

const FIELD: Record<string, string> = {
  email: "email",
  password: "password",
  code: "code",
  "new-password": "new password",
  "card-number": "card number",
  "card-expiry": "card expiry",
  "card-cvc": "card CVC",
  "card-name": "cardholder name",
};

/** One history line. Events carry an origin, a field kind or a vault path at most. */
export function eventLabel(event: TurnlessBrowserEvent): string {
  switch (event.kind) {
    case "opened":
      return "Opened";
    case "popup_as_tab":
      return "Pop-up opened as a tab";
    case "origin_blocked":
      return `Blocked ${event.detail ?? "another site"}`;
    case "fill_done":
      return `Filled ${FIELD[event.detail ?? ""] ?? "a field"} from the vault`;
    case "key_capture_armed":
      return "Ready to save the next key shown";
    case "key_saved":
      return `Key saved to ${event.detail ?? "the vault"}`;
    case "link_opened":
      return "Opened the emailed link";
    case "session_restored":
      return `Signed-in session loaded from ${event.detail ?? "the vault"}`;
    case "session_saved":
      return `Signed-in session saved to ${event.detail ?? "the vault"}`;
  }
}

/** What the picture area shows: the masked picture, or a grey box and why. */
export function pictureNote(tab: Pick<TurnlessBrowserTab, "thumbnail" | "view">): string | null {
  if (tab.view === "unavailable")
    return "No picture: the page couldn't be checked for private text";
  if (tab.thumbnail) return null;
  if (tab.view === "not_on_screen") return "Another tab is on screen";
  return "No picture yet";
}
