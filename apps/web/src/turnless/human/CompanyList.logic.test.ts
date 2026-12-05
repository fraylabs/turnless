// @effect-diagnostics globalConsole:off - the scratch-tab count proof prints both counts.
import { describe, expect, it } from "vite-plus/test";
import {
  attentionCount,
  chatGroups,
  chatsTabSelection,
  LIST_TABS,
  noProjectCount,
  runningAgentRows,
  threadTab,
} from "./CompanyList.logic";
import { agent } from "./human.test-fixtures";
import { sidebarTeamRow } from "./SidebarTeam.logic";

type Chat = { readonly id: string; readonly projectId: string };
const projects = new Map([
  ["app", { title: "Northwind app", scratch: false }],
  ["site", { title: "Northwind site", scratch: false }],
  ["scratch-1", { title: "Scratch one", scratch: true }],
  ["scratch-2", { title: "Scratch two", scratch: true }],
]);
const chat = (id: string, projectId: string): Chat => ({ id, projectId });
const projectOf = (thread: Chat) => projects.get(thread.projectId);

describe("#90-C list tabs and chats", () => {
  it("#90-C1 has the three tabs Characters, Agents, Chats, and nothing else", () => {
    expect(LIST_TABS.map((entry) => entry.label)).toEqual(["Characters", "Agents", "Chats"]);
  });

  it("#90-C2 lists every chat the old scratch tab held as a No project chat, none moved or lost", () => {
    const threads = [
      chat("a", "app"),
      chat("b", "scratch-1"),
      chat("c", "site"),
      chat("d", "scratch-2"),
      chat("e", "scratch-1"),
      chat("f", "app"),
    ];
    // What the old scratch tab counted before: chats in scratch projects.
    const scratchTabBefore = threads.filter((thread) => projectOf(thread)?.scratch).length;
    const groups = chatGroups(threads, projectOf);
    const noProjectAfter = noProjectCount(groups);
    console.info(`Scratch tab before: ${scratchTabBefore}; No project after: ${noProjectAfter}`);
    expect(noProjectAfter).toBe(scratchTabBefore);
    // Every chat is in exactly one group, in the order it was given.
    expect(groups.flatMap((group) => group.threads.map((thread) => thread.id)).toSorted()).toEqual(
      threads.map((thread) => thread.id).toSorted(),
    );
    expect(groups.map((group) => group.title)).toEqual([
      "Northwind app",
      "Northwind site",
      "No project",
    ]);
    expect(groups.at(-1)?.threads.map((thread) => thread.id)).toEqual(["b", "d", "e"]);
  });

  it("#90-C2b old Cleanroom count = No project + scratch-project characters + scratch-project agents, each on its own tab", () => {
    type Thread = Chat & {
      readonly pinned: boolean;
      readonly kind: "chat" | "agent";
      readonly onTeam: boolean;
    };
    const thread = (
      id: string,
      projectId: string,
      extra: Partial<Pick<Thread, "pinned" | "kind" | "onTeam">> = {},
    ): Thread => ({ id, projectId, pinned: false, kind: "chat", onTeam: false, ...extra });
    const live = [
      thread("a", "app"),
      thread("b", "scratch-1"),
      thread("p1", "scratch-1", { pinned: true }),
      thread("p2", "app", { pinned: true }),
      thread("d", "scratch-2"),
      thread("p3", "scratch-2", { pinned: true }),
      // Characters in scratch projects (one pinned) list on the Characters tab.
      thread("char-1", "scratch-1", { onTeam: true }),
      thread("char-2", "scratch-2", { onTeam: true, pinned: true }),
      thread("char-app", "app", { onTeam: true }),
      // Agents in scratch projects list on the Agents tab, as runs under a character.
      thread("agent-1", "scratch-1", { kind: "agent" }),
      thread("agent-2", "scratch-2", { kind: "agent", pinned: true }),
      thread("agent-app", "app", { kind: "agent" }),
    ];
    const tabOf = (entry: Thread) =>
      threadTab({ feedReady: true, onTeam: entry.onTeam, ephemeral: false, kind: entry.kind });
    // The base formula: every live thread in a scratch project, whatever it was.
    const cleanroomBefore = live.filter((entry) => projectOf(entry)?.scratch).length;

    // Chats tab: the sidebar's own selection and tab classification.
    const selection = chatsTabSelection({
      pinned: live.filter((entry) => entry.pinned),
      active: live.filter((entry) => !entry.pinned),
      isPlainChat: (entry) => tabOf(entry) === "chats",
      projectOf,
    });
    // Characters tab: the rows the sidebar builds for the live characters.
    const characterThreads = live.filter((entry) => tabOf(entry) === "characters");
    const characterRows = characterThreads.map(
      (entry) =>
        sidebarTeamRow(
          {
            ...agent,
            id: entry.id,
            name: entry.id,
            // Each agent thread has a run under the character in its own project.
            runningAgents: live
              .filter(
                (other) =>
                  other.kind === "agent" &&
                  other.projectId === entry.projectId &&
                  tabOf(other) === "agents",
              )
              .map((other) => ({ id: `run-of-${other.id}`, name: "cut-reel" })),
          },
          false,
        ) ?? undefined,
    );
    const agentRows = runningAgentRows(characterRows);

    const scratchCharacters = characterThreads.filter((entry) => projectOf(entry)?.scratch);
    const scratchAgents = live.filter(
      (entry) => tabOf(entry) === "agents" && projectOf(entry)?.scratch,
    );
    console.info(
      `Cleanroom before: ${cleanroomBefore}; No project after: ${selection.noProject} + ` +
        `scratch characters ${scratchCharacters.length} + scratch agents ${scratchAgents.length}`,
    );
    expect(cleanroomBefore).toBe(8);
    // Counting No project alone loses characters and agents: it must not be the whole sum.
    expect(selection.noProject).toBeLessThan(cleanroomBefore);
    expect(selection.noProject + scratchCharacters.length + scratchAgents.length).toBe(
      cleanroomBefore,
    );

    // Pinned scratch chats carry the No project mark; a pinned project chat does not.
    expect(selection.pinnedChats.map((chat) => [chat.thread.id, chat.noProject])).toEqual([
      ["p1", true],
      ["p2", false],
      ["p3", true],
    ]);
    expect(selection.groups.at(-1)?.threads.map((entry) => entry.id)).toEqual(["b", "d"]);

    // Every scratch-project character row shows on the Characters tab, none on Chats.
    expect(characterRows.map((row) => row?.agent.id)).toEqual(
      expect.arrayContaining(scratchCharacters.map((entry) => entry.id)),
    );
    // Every scratch-project agent shows on the Agents tab (a run row under the character
    // of its project), none on Chats.
    for (const entry of scratchAgents) {
      expect(agentRows.map((run) => run.id)).toContain(`run-of-${entry.id}`);
    }
    const listedChats = [
      ...selection.pinnedChats.map((chat) => chat.thread.id),
      ...selection.groups.flatMap((group) => group.threads.map((entry) => entry.id)),
    ];
    for (const entry of [...scratchCharacters, ...scratchAgents])
      expect(listedChats).not.toContain(entry.id);
    // No thread is on two tabs and every thread of the sum is listed once.
    expect(listedChats).toHaveLength(live.filter((entry) => tabOf(entry) === "chats").length);
  });

  it("#90-C3 shows no No project group when no chat is scratch", () => {
    const groups = chatGroups([chat("a", "app")], projectOf);
    expect(noProjectCount(groups)).toBe(0);
    expect(groups.map((group) => group.title)).toEqual(["Northwind app"]);
  });
});

describe("#90-C characters and agents", () => {
  const row = (extra: Partial<typeof agent>) => sidebarTeamRow({ ...agent, ...extra }, false)!;
  const waiting = {
    reason: "Pick a format",
    inboxTarget: { ...agent, id: "q" } as never,
  } as never;

  it("#90-C4 counts the characters waiting on you plus the stuck ones, the old Attention strip's set", () => {
    const rows = [
      row({ id: "working", execution: "running" }),
      row({ id: "waiting", humanWait: waiting }),
      row({ id: "stuck", problem: { reason: "Signed out", fix: null } }),
      row({ id: "ready" }),
      undefined,
    ];
    expect(attentionCount(rows)).toBe(2);
    expect(attentionCount([])).toBe(0);
  });

  it("#90-C5 lists each running agent with the character it works for", () => {
    const rows = [
      row({
        id: "video",
        name: "Video",
        runningAgents: [
          { id: "run-1", name: "cut-reel" },
          { id: "run-2", name: "  " },
        ],
      }),
      row({ id: "growth", name: "Growth" }),
      row({ id: "social", name: "Social", runningAgents: [{ id: "run-3", name: "draft-post" }] }),
    ];
    expect(runningAgentRows(rows)).toEqual([
      { id: "run-1", name: "cut-reel", characterId: "video", characterName: "Video" },
      { id: "run-2", name: "Agent", characterId: "video", characterName: "Video" },
      { id: "run-3", name: "draft-post", characterId: "social", characterName: "Social" },
    ]);
  });
});
