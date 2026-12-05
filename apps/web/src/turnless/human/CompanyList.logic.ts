import { needsYou, type SidebarTeamRow } from "./SidebarTeam.logic";

/** The list under the menu has three tabs. */
export type ListTab = "characters" | "agents" | "chats";
export const LIST_TABS: ReadonlyArray<{ readonly id: ListTab; readonly label: string }> = [
  { id: "characters", label: "Characters" },
  { id: "agents", label: "Agents" },
  { id: "chats", label: "Chats" },
];

/** Where former scratch chats list: with the plain chats, under this heading. */
const NO_PROJECT_LABEL = "No project";
const NO_PROJECT_KEY = "no-project";

export interface ChatGroup<T> {
  readonly key: string;
  readonly title: string;
  readonly threads: T[];
}

/**
 * Plain chats grouped by project in the order given (each project sits where its
 * newest chat is). Chats in scratch projects are not hidden under a tab of their
 * own: all of them share one "No project" group, listed last. No chat is moved,
 * merged, archived or deleted; the projects underneath stay as they are.
 */
export function chatGroups<T extends { readonly projectId: string }>(
  threads: ReadonlyArray<T>,
  projectOf: (thread: T) => { readonly title: string; readonly scratch: boolean } | undefined,
): ChatGroup<T>[] {
  const groups = new Map<string, ChatGroup<T>>();
  for (const thread of threads) {
    const project = projectOf(thread);
    const scratch = project?.scratch === true;
    const key = scratch ? NO_PROJECT_KEY : thread.projectId;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        title: scratch ? NO_PROJECT_LABEL : (project?.title ?? "Project"),
        threads: [],
      };
      groups.set(key, group);
    }
    group.threads.push(thread);
  }
  const ordered = [...groups.values()];
  return [
    ...ordered.filter((group) => group.key !== NO_PROJECT_KEY),
    ...ordered.filter((group) => group.key === NO_PROJECT_KEY),
  ];
}

/** How many chats the list shows as "No project" (the scratch projects' chats). */
export const noProjectCount = (groups: ReadonlyArray<ChatGroup<unknown>>): number =>
  groups.find((group) => group.key === NO_PROJECT_KEY)?.threads.length ?? 0;

/** The tab a live thread lists on; "none" is a one-shot hire, which never gets a row. */
type ThreadTab = "chats" | "characters" | "agents" | "none";

/**
 * Which tab lists a thread. Before the feed has read the roster every thread is a
 * chat; after it, a rostered thread is a character, an agent's own thread belongs to
 * the Agents tab (its row is the run under its character), and the rest are chats.
 */
export function threadTab(input: {
  readonly feedReady: boolean;
  readonly onTeam: boolean;
  readonly ephemeral: boolean;
  readonly kind: string | undefined;
}): ThreadTab {
  if (!input.feedReady) return "chats";
  if (input.onTeam) return input.ephemeral ? "none" : "characters";
  return input.kind === "agent" ? "agents" : "chats";
}

/** A pinned chat row: the chat, and whether it sits in a scratch project ("No project"). */
export interface PinnedChat<T> {
  readonly thread: T;
  readonly noProject: boolean;
}

/**
 * What the Chats tab lists, from the live threads split into pinned and unpinned:
 * pinned plain chats first (a scratch one carries the "No project" mark), then the
 * unpinned ones by project with former scratch chats under "No project". `noProject`
 * counts both pinned and unpinned, so it is the old scratch-tab count of plain chats.
 */
export function chatsTabSelection<T extends { readonly projectId: string }>(input: {
  readonly pinned: ReadonlyArray<T>;
  readonly active: ReadonlyArray<T>;
  readonly isPlainChat: (thread: T) => boolean;
  readonly projectOf: (
    thread: T,
  ) => { readonly title: string; readonly scratch: boolean } | undefined;
}) {
  const groups = chatGroups(input.active.filter(input.isPlainChat), input.projectOf);
  const pinnedChats: PinnedChat<T>[] = input.pinned.filter(input.isPlainChat).map((thread) => ({
    thread,
    noProject: input.projectOf(thread)?.scratch === true,
  }));
  const noProject = noProjectCount(groups) + pinnedChats.filter((chat) => chat.noProject).length;
  return { groups, pinnedChats, noProject };
}

/** The label a pinned scratch chat carries, same words as its group heading. */
export const NO_PROJECT_MARK = NO_PROJECT_LABEL;

/**
 * The amber number on the Characters tab: characters waiting on you plus stuck ones,
 * the set the older Attention strip counted (`needsYou`).
 */
export const attentionCount = (rows: ReadonlyArray<SidebarTeamRow | undefined>): number =>
  rows.filter((row) => needsYou(row)).length;

export interface AgentListRow {
  /** The running agent's own ID. */
  readonly id: string;
  /** What it is running, e.g. its skill's name. */
  readonly name: string;
  /** The character it works for: its conversation's ID and name. */
  readonly characterId: string;
  readonly characterName: string;
}

/** Every agent running under a character, one row each, in the characters' order. */
export function runningAgentRows(rows: ReadonlyArray<SidebarTeamRow | undefined>): AgentListRow[] {
  return rows.flatMap((row) =>
    (row?.agent.runningAgents ?? []).map((run) => ({
      id: run.id,
      name: run.name.trim() || "Agent",
      characterId: row!.agent.id,
      characterName: row!.agent.name,
    })),
  );
}
