// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)

/**
 * The link path of each Turnless tab and screen, in one place: Stack.tsx builds its navigators
 * from these strings, and the routing test reads the same table to prove an old link lands on its
 * new screen. A tab's path is the prefix; a screen's path follows it.
 */
export const TURNLESS_TAB_PATHS = {
  Inbox: "",
  Issues: "issues",
  Company: "company",
  Chat: "chat",
  // The settings sheet is not a tab, but the vault app's screens live under it.
  Settings: "settings",
} as const;

export type TurnlessRouteTab = keyof typeof TURNLESS_TAB_PATHS;

export const TURNLESS_SCREEN_PATHS = {
  InboxHome: { tab: "Inbox", path: "" },
  IssuesList: { tab: "Issues", path: "" },
  Todo: { tab: "Issues", path: "todo/:environmentId" },
  Outcomes: { tab: "Issues", path: "outcomes/:environmentId" },
  CompanyHome: { tab: "Company", path: "" },
  CompanyPage: { tab: "Company", path: "page" },
  Rules: { tab: "Company", path: "rules/:environmentId" },
  Search: { tab: "Company", path: "search/:environmentId" },
  Skills: { tab: "Company", path: "skills/:environmentId" },
  Meetings: { tab: "Company", path: "meetings/:environmentId" },
  MeetingChat: {
    tab: "Company",
    path: "meeting/:environmentId/:projectId/:meetingId/:title",
  },
  Board: { tab: "Company", path: "board/:environmentId" },
  ExtensionScreen: { tab: "Company", path: "extension/:environmentId/:extension/:screen" },
  ChatTab: { tab: "Chat", path: "" },
  SettingsActAs: { tab: "Settings", path: "actas" },
  SettingsActAsScreen: { tab: "Settings", path: "actas/:environmentId/:extension/:screen" },
} as const;

export type TurnlessScreenName = keyof typeof TURNLESS_SCREEN_PATHS;

export interface ResolvedTurnlessPath {
  readonly tab: TurnlessRouteTab;
  readonly screen: TurnlessScreenName;
  readonly params: Readonly<Record<string, string>>;
}

const join = (...parts: string[]) => parts.filter((part) => part.length > 0).join("/");

/** Which screen a link path opens, with its route and query params; null when none matches. */
export function resolveTurnlessPath(link: string): ResolvedTurnlessPath | null {
  const queryAt = link.indexOf("?");
  const pathname = queryAt === -1 ? link : link.slice(0, queryAt);
  const query = new URLSearchParams(queryAt === -1 ? "" : link.slice(queryAt + 1));
  const segments = pathname.split("/").filter((segment) => segment.length > 0);
  // Longest pattern first: "actas/:a/:b/:c" must win over "actas".
  const candidates = (Object.keys(TURNLESS_SCREEN_PATHS) as TurnlessScreenName[])
    .map((screen) => {
      const entry = TURNLESS_SCREEN_PATHS[screen];
      const pattern = join(TURNLESS_TAB_PATHS[entry.tab], entry.path)
        .split("/")
        .filter((part) => part.length > 0);
      return { screen, tab: entry.tab as TurnlessRouteTab, pattern };
    })
    .sort((a, b) => b.pattern.length - a.pattern.length);
  for (const candidate of candidates) {
    if (candidate.pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    const matches = candidate.pattern.every((part, index) => {
      const segment = segments[index] ?? "";
      if (part.startsWith(":")) {
        params[part.slice(1)] = decodeURIComponent(segment);
        return true;
      }
      return part === segment;
    });
    if (!matches) continue;
    for (const [key, value] of query) params[key] = value;
    return { tab: candidate.tab, screen: candidate.screen, params };
  }
  return null;
}
