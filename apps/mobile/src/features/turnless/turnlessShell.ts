// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { TurnlessCompanyDirectory } from "@t3tools/contracts";

import type { Bookmark } from "./bookmarks";
import { bookmarkKey } from "./bookmarks";
import { agentLine, agentStatus, relativeAge, type AgentStatus, type HumanAgent } from "./model";

/**
 * The phone's frame (issue #91, the #88 plan): a bottom bar of Inbox, Issues, Company and Chat.
 * Company holds three tabs (Characters, Agents, Chats) and the company's own page. Everything
 * here is plain data and functions, so the routing and the lists are tested without a screen.
 */
export type TurnlessTab = "Inbox" | "Issues" | "Company" | "Chat";

export const TURNLESS_TABS: ReadonlyArray<{
  readonly route: TurnlessTab;
  readonly title: string;
}> = [
  { route: "Inbox", title: "Inbox" },
  { route: "Issues", title: "Issues" },
  { route: "Company", title: "Company" },
  { route: "Chat", title: "Chat" },
];

export type CompanyTab = "characters" | "agents" | "chats";

export const COMPANY_TABS: ReadonlyArray<{ readonly tab: CompanyTab; readonly title: string }> = [
  { tab: "characters", title: "Characters" },
  { tab: "agents", title: "Agents" },
  { tab: "chats", title: "Chats" },
];

export const DEFAULT_COMPANY_TAB: CompanyTab = "characters";

export function isCompanyTab(value: unknown): value is CompanyTab {
  return COMPANY_TABS.some((entry) => entry.tab === value);
}

/** The Inbox title and tab badge: today's count of what waits on you, unchanged. */
export function inboxTitle(count: number | null): string {
  return count ? `Inbox ${count}` : "Inbox";
}

// ── Old links ────────────────────────────────────────────────────────────────────────────────

/**
 * Old deep links keep working: the path of each page of the old bar and its menu is rewritten to
 * its new place before it is read. The old Agents page listed characters, so it lands on the Characters tab
 * and never on the Agents tab. Query strings survive. A path that was never an old page comes back unchanged.
 */
export function rewriteLegacyPath(path: string): string {
  const queryAt = path.indexOf("?");
  const pathname = queryAt === -1 ? path : path.slice(0, queryAt);
  const query = queryAt === -1 ? "" : path.slice(queryAt + 1);
  const joinQuery = (extra: string) => {
    const merged = [extra, query].filter((part) => part.length > 0).join("&");
    return merged ? `?${merged}` : "";
  };
  const segments = pathname.split("/").filter((segment) => segment.length > 0);
  const [head, ...rest] = segments;
  const tail = rest.length > 0 ? `/${rest.join("/")}` : "";
  switch (head) {
    case "chats":
      return `/company${joinQuery("tab=chats")}`;
    case "team":
      // team/:environmentId lists characters.
      return `/company${joinQuery(`tab=characters${rest[0] ? `&environmentId=${encodeURIComponent(rest[0])}` : ""}`)}`;
    case "todo":
      return `/issues/todo${tail}${joinQuery("")}`;
    case "outcomes":
      return `/issues/outcomes${tail}${joinQuery("")}`;
    case "meetings":
      return `/company/meetings${tail}${joinQuery("")}`;
    case "meeting":
      return `/company/meeting${tail}${joinQuery("")}`;
    case "board":
      return `/company/board${tail}${joinQuery("")}`;
    case "bookmarks":
      return `/company/page${joinQuery("")}`;
    case "extensions":
      // extensions alone was the vault app's list; extensions/:env/:extension/:screen a screen.
      return rest.length === 0
        ? `/settings/actas${joinQuery("")}`
        : `/company/extension${tail}${joinQuery("")}`;
    default:
      return path;
  }
}

// ── Chat tab ─────────────────────────────────────────────────────────────────────────────────

export interface LastChat {
  readonly environmentId: string;
  readonly threadId: string;
}

export type ChatTabTarget =
  | { readonly kind: "chat"; readonly chat: LastChat }
  | { readonly kind: "chats-tab" };

/**
 * Chat goes back to the chat last open; with none (or one that no longer exists) it opens the
 * Chats tab.
 */
export function chatTabTarget(
  last: LastChat | null,
  exists: (chat: LastChat) => boolean,
): ChatTabTarget {
  return last && exists(last) ? { kind: "chat", chat: last } : { kind: "chats-tab" };
}

export function sanitizeLastChat(value: unknown): LastChat | null {
  if (!value || typeof value !== "object") return null;
  const { environmentId, threadId } = value as Record<string, unknown>;
  return typeof environmentId === "string" &&
    environmentId.length > 0 &&
    environmentId.length <= 200 &&
    typeof threadId === "string" &&
    threadId.length > 0 &&
    threadId.length <= 200
    ? { environmentId, threadId }
    : null;
}

// ── Company page: Pinned and the rows under it ──────────────────────────────────────────────

export type PinnedRow = Extract<Bookmark, { kind: "project" | "extension" }>;

/** Pinned projects and vault screens (the saved pins, minus chats), newest first. */
export function pinnedRows(bookmarks: ReadonlyArray<Bookmark>): PinnedRow[] {
  return bookmarks.filter(
    (bookmark): bookmark is PinnedRow =>
      bookmark.kind === "project" || bookmark.kind === "extension",
  );
}

export const PINNED_KIND_LABEL = { project: "Project", extension: "Vault screen" } as const;

export type CompanyPageTarget = "Rules" | "Search" | "Meetings" | "Board" | "Skills" | "settings";

export const COMPANY_PAGE_ROWS: ReadonlyArray<{
  readonly id: string;
  readonly title: string;
  readonly target: CompanyPageTarget;
}> = [
  { id: "rules", title: "Rules the company follows", target: "Rules" },
  { id: "meetings", title: "Meetings", target: "Meetings" },
  { id: "messages", title: "Messages", target: "Board" },
  { id: "skills", title: "Skills", target: "Skills" },
  { id: "settings", title: "Settings", target: "settings" },
];

export interface MeetingsSummary {
  readonly unread: number;
  readonly total: number;
  readonly running: ReadonlyArray<{
    readonly id: string;
    readonly projectId: string;
    readonly title: string;
  }>;
}

interface MeetingLike {
  readonly id: string;
  readonly project_id: string;
  readonly title: string;
  readonly state: "open" | "closed";
  readonly unread?: boolean | number | undefined;
}

/** What the company page and the Chats tab need from the meeting list. */
export function meetingsSummary(meetings: ReadonlyArray<MeetingLike>): MeetingsSummary {
  const seen = new Set<string>();
  const unique = meetings.filter((meeting) => {
    const key = `${meeting.project_id}\u0000${meeting.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    unread: unique.filter((meeting) => Boolean(meeting.unread)).length,
    total: unique.length,
    running: unique
      .filter((meeting) => meeting.state === "open")
      .map((meeting) => ({ id: meeting.id, projectId: meeting.project_id, title: meeting.title })),
  };
}

/** The Meetings line's unread count (grey on the row), or empty when nothing is unread. */
export const unreadBadge = (unread: number): string => (unread > 0 ? String(unread) : "");

// ── Agents tab ───────────────────────────────────────────────────────────────────────────────

export interface AgentTabRow {
  readonly id: string;
  readonly name: string;
  readonly characterName: string;
  readonly characterInitial: string;
  readonly characterThreadId: string;
}

/**
 * Running agents, each with its character's picture (the first letter, as on the desktop). An
 * agent does one piece of work and finishes; a finished one leaves the tab and stays on its issue.
 */
export function agentTabRows(agents: ReadonlyArray<HumanAgent>): AgentTabRow[] {
  const seen = new Set<string>();
  const rows: AgentTabRow[] = [];
  for (const character of agents) {
    if (character.ephemeral === true) continue;
    for (const run of character.runningAgents ?? []) {
      if (seen.has(run.id)) continue;
      seen.add(run.id);
      rows.push({
        id: run.id,
        name: run.name.trim() || "Agent",
        characterName: character.name,
        characterInitial: characterInitial(character.name),
        characterThreadId: character.threadId,
      });
    }
  }
  return rows;
}

// ── Chats tab ────────────────────────────────────────────────────────────────────────────────

/** A scratch project shows as "No project", the way the Cleanroom tab's chats do on the desktop. */
export const NO_PROJECT_LABEL = "No project";

export function chatProjectLabel(project: {
  readonly title: string;
  readonly scratch?: boolean | undefined;
}): string {
  return project.scratch === true ? NO_PROJECT_LABEL : project.title;
}

export interface PinnedChatRow {
  readonly key: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly projectLabel: string;
}

interface ChatThread {
  readonly environmentId: string;
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly archivedAt: string | null;
}

/**
 * Pinned chats (the chat bookmarks) sit at the top of the Chats tab with a pin. A pinned chat
 * that was archived or deleted is not shown; its pin stays in the saved list.
 */
export function pinnedChatRows(
  bookmarks: ReadonlyArray<Bookmark>,
  threads: ReadonlyArray<ChatThread>,
  projects: ReadonlyArray<{
    readonly environmentId: string;
    readonly id: string;
    readonly title: string;
    readonly scratch?: boolean | undefined;
  }>,
): PinnedChatRow[] {
  const rows: PinnedChatRow[] = [];
  for (const bookmark of bookmarks) {
    if (bookmark.kind !== "chat") continue;
    const thread = threads.find(
      (candidate) =>
        candidate.environmentId === bookmark.environmentId &&
        candidate.id === bookmark.threadId &&
        candidate.archivedAt === null,
    );
    if (!thread) continue;
    const project = projects.find(
      (candidate) =>
        candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
    );
    rows.push({
      key: bookmarkKey(bookmark),
      environmentId: bookmark.environmentId,
      threadId: bookmark.threadId,
      title: thread.title || bookmark.label,
      projectLabel: project ? chatProjectLabel(project) : NO_PROJECT_LABEL,
    });
  }
  return rows;
}

// ── Company name and its menu ────────────────────────────────────────────────────────────────

type Company = TurnlessCompanyDirectory["companies"][number];

/** The company whose name sits on top: the saved choice, else the first one. */
export function currentCompany(
  companies: ReadonlyArray<Company>,
  savedId: string | null | undefined,
): Company | null {
  return companies.find((company) => company.id === savedId) ?? companies[0] ?? null;
}

const noCompanyProjects: ReadonlyArray<string> = [];

/** The selected company's projects, or no scope until the directory is available. */
export function companyProjectIds(company: Company | null): ReadonlyArray<string> {
  return company?.projectIds ?? noCompanyProjects;
}

const COMPANY_MENU_SETTINGS = "menu:settings";
const COMPANY_MENU_CONNECTIONS = "menu:connections";
const COMPANY_MENU_PICK = "company:";

export interface CompanyMenuItem {
  readonly id: string;
  readonly title: string;
  readonly checked: boolean;
  /** A heading row for the list under it; not pressable. */
  readonly heading?: boolean;
  /** Shown but does nothing on the phone (a team's settings page is on the desktop only). */
  readonly disabled?: boolean;
}

/**
 * The arrow's menu, as far as the phone can do each part: the companies (the current one
 * checked), the teams of the current company (listed, not pressable: the desktop opens Team
 * settings from them and the phone has no such page), then connections and settings. New company, Add a
 * pack and the company folders go through the desktop's welcome and settings pages, which the
 * phone doesn't have.
 */
export function companyMenu(
  companies: ReadonlyArray<Company>,
  current: Company | null,
): CompanyMenuItem[] {
  return [
    ...(companies.length > 0
      ? [{ id: "heading:companies", title: "Companies", checked: false, heading: true }]
      : []),
    ...companies.map((company) => ({
      id: `${COMPANY_MENU_PICK}${company.id}`,
      title: company.name,
      checked: company.id === current?.id,
    })),
    ...(current && current.teams.length > 0
      ? [
          { id: "heading:teams", title: "Teams", checked: false, heading: true },
          ...current.teams.map((team) => ({
            id: `team:${team.id}`,
            title: team.name,
            checked: false,
            disabled: true,
          })),
        ]
      : []),
    { id: COMPANY_MENU_CONNECTIONS, title: "Accounts & connections", checked: false },
    { id: COMPANY_MENU_SETTINGS, title: "App settings", checked: false },
  ];
}

export type CompanyMenuChoice =
  | { readonly kind: "company"; readonly id: string }
  | { readonly kind: "connections" }
  | { readonly kind: "settings" }
  | { readonly kind: "none" };

export function chooseCompanyMenuItem(id: string): CompanyMenuChoice {
  if (id === COMPANY_MENU_SETTINGS) return { kind: "settings" };
  if (id === COMPANY_MENU_CONNECTIONS) return { kind: "connections" };
  if (id.startsWith(COMPANY_MENU_PICK) && id.length > COMPANY_MENU_PICK.length)
    return { kind: "company", id: id.slice(COMPANY_MENU_PICK.length) };
  return { kind: "none" };
}

// ── Character rows ───────────────────────────────────────────────────────────────────────────

/** Working is sky blue, as on the desktop; Waiting on you amber; Stuck red; Ready has no dot. */
export const STATUS_DOT_COLOR: Record<AgentStatus, string | null> = {
  Working: "#0ea5e9",
  "Waiting on you": "#f59e0b",
  Stuck: "#ef4444",
  Ready: null,
  Off: null,
  Unknown: null,
};

const AVATAR_COLORS = ["#e8735a", "#d9a441", "#5aa0d9", "#7d6ad9", "#4fae7a", "#b5659e"] as const;

/** The round picture's colour: the character's look when it has one, else a steady pick by name. */
export function avatarColor(character: Pick<HumanAgent, "name" | "look">): string {
  const index =
    character.look !== undefined
      ? character.look.family
      : [...character.name].reduce((sum, letter) => sum + letter.charCodeAt(0), 0);
  return AVATAR_COLORS[index % AVATAR_COLORS.length] ?? AVATAR_COLORS[0];
}

export function characterInitial(name: string): string {
  return name.trim().slice(0, 1).toUpperCase() || "?";
}

/**
 * The amber number on the Characters tab: rows waiting on you plus stuck rows. The desktop's own
 * "attention" count covers the same two states.
 */
export function attentionCount(
  characters: ReadonlyArray<{ readonly status: AgentStatus }>,
): number {
  return characters.filter((c) => c.status === "Waiting on you" || c.status === "Stuck").length;
}

/**
 * The one line under a character's name, with the state said in words (the dot only colours it):
 * Waiting on you and Stuck begin with their state; Working says what it is doing; Ready says it is
 * idle and when it last moved.
 */
export function characterRowText(agent: HumanAgent, nowMs: number): string {
  const status = agentStatus(agent);
  const line = agentLine(agent);
  switch (status) {
    case "Stuck":
      return `Stuck: ${line.now}`;
    case "Waiting on you":
      return `Waiting on you: ${line.now}`;
    case "Working":
      return agent.current ? `Now: ${line.now}` : line.now;
    case "Off":
      return "Off";
    case "Ready":
    case "Unknown": {
      if (agent.current) return `Now: ${line.now}`;
      const age = agent.lastActiveAt ? relativeAge(agent.lastActiveAt, nowMs) : "";
      return age ? `Idle · last moved ${age}` : "Idle";
    }
  }
}
