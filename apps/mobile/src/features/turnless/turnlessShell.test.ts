// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { TurnlessCompanyDirectory } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { bookmarkRoute, type Bookmark } from "./bookmarks";
import type { HumanAgent } from "./model";
import { inboxAddSecretRoute, saveSecret } from "./saveSecret";
import { resolveTurnlessPath } from "./turnlessRoutes";
import {
  agentTabRows,
  attentionCount,
  avatarColor,
  chatProjectLabel,
  chatTabTarget,
  characterRowText,
  chooseCompanyMenuItem,
  COMPANY_PAGE_ROWS,
  COMPANY_TABS,
  companyMenu,
  currentCompany,
  inboxTitle,
  meetingsSummary,
  NO_PROJECT_LABEL,
  pinnedChatRows,
  pinnedRows,
  rewriteLegacyPath,
  sanitizeLastChat,
  STATUS_DOT_COLOR,
  TURNLESS_TABS,
  unreadBadge,
} from "./turnlessShell";

const agent = (over: Record<string, unknown>): HumanAgent =>
  ({
    name: "Ana",
    role: "Growth",
    threadId: "thread-ana",
    projectId: "project-1",
    lifecycle: "active",
    execution: "idle",
    ...over,
  }) as unknown as HumanAgent;

const chat = (id: string, label = `Chat ${id}`): Bookmark => ({
  kind: "chat",
  environmentId: "env-1",
  threadId: id,
  label,
});
const project: Bookmark = {
  kind: "project",
  environmentId: "env-1",
  projectKey: "p-1",
  label: "Recipe app",
};
const vaultScreen: Bookmark = {
  kind: "extension",
  environmentId: "env-1",
  extension: "actas",
  screen: "logins",
  label: "ActAs › Logins",
};

describe("91-A the bottom bar", () => {
  it("is exactly Inbox, Issues, Company, Chat", () => {
    expect(TURNLESS_TABS.map((tab) => tab.title)).toEqual(["Inbox", "Issues", "Company", "Chat"]);
    expect(TURNLESS_TABS.map((tab) => tab.route)).toEqual(["Inbox", "Issues", "Company", "Chat"]);
  });

  it("91-A Inbox keeps today's count in its title", () => {
    expect(inboxTitle(null)).toBe("Inbox");
    expect(inboxTitle(0)).toBe("Inbox");
    expect(inboxTitle(3)).toBe("Inbox 3");
  });
});

describe("91-B Inbox Add secret", () => {
  it("opens today's secret screen for the same computer", () => {
    expect(inboxAddSecretRoute("env-1")).toEqual({
      name: "AddSecret",
      params: { environmentId: "env-1" },
    });
  });

  it("saves through the same vault call as before, with a made-up vault", async () => {
    const calls: unknown[] = [];
    const vault = async (request: unknown) => {
      calls.push(request);
      return { _tag: "Success", value: { path: "/new/20261119-aaaa", reason: null } } as never;
    };
    const after = await saveSecret(vault, "env-1" as never, {
      value: "made-up-value",
      note: " a note ",
    });
    expect(calls).toEqual([
      { environmentId: "env-1", input: { value: "made-up-value", note: "a note" } },
    ]);
    expect(after).toEqual({
      value: "",
      note: "",
      outcome: { saved: true, text: "Saved to /new/20261119-aaaa" },
    });
  });

  it("keeps the value when the vault does not answer", async () => {
    const vault = async () => ({ _tag: "Failure" }) as never;
    const after = await saveSecret(vault, "env-1" as never, { value: "made-up-value", note: "" });
    expect(after.value).toBe("made-up-value");
    expect(after.outcome.saved).toBe(false);
  });
});

describe("91-C Company", () => {
  const companies: TurnlessCompanyDirectory["companies"] = [
    {
      id: "c-1",
      name: "Northwind Studio",
      folder: "/made/up/one",
      projectFolders: [],
      writeExceptions: [],
      projectIds: ["project-1"],
      teams: [
        { id: "t-1", name: "Content", folder: "/made/up/one", projectIds: [], threadIds: [] },
      ],
    },
    {
      id: "c-2",
      name: "Second Co",
      folder: "/made/up/two",
      projectFolders: [],
      writeExceptions: [],
      projectIds: [],
      teams: [],
    },
  ];

  it("has the tabs Characters, Agents, Chats", () => {
    expect(COMPANY_TABS.map((entry) => entry.title)).toEqual(["Characters", "Agents", "Chats"]);
  });

  it("puts the company's name on top: the saved one, else the first", () => {
    expect(currentCompany(companies, "c-2")?.name).toBe("Second Co");
    expect(currentCompany(companies, null)?.name).toBe("Northwind Studio");
    expect(currentCompany(companies, "gone")?.name).toBe("Northwind Studio");
    expect(currentCompany([], null)).toBeNull();
  });

  it("opens the company menu from the arrow: companies (current checked), teams, connections, settings", () => {
    const menu = companyMenu(companies, companies[0] ?? null);
    expect(menu.map((item) => [item.title, item.checked])).toEqual([
      ["Companies", false],
      ["Northwind Studio", true],
      ["Second Co", false],
      ["Teams", false],
      ["Content", false],
      ["Accounts & connections", false],
      ["App settings", false],
    ]);
    // The team rows are listed but not pressable, like the headings: the phone has no Team settings.
    expect(menu.filter((item) => item.disabled || item.heading).map((item) => item.title)).toEqual([
      "Companies",
      "Teams",
      "Content",
    ]);
    expect(menu.find((item) => item.title === "Content")?.disabled).toBe(true);
    expect(chooseCompanyMenuItem("team:t-1")).toEqual({ kind: "none" });
    expect(chooseCompanyMenuItem("company:c-2")).toEqual({ kind: "company", id: "c-2" });
    expect(chooseCompanyMenuItem("menu:settings")).toEqual({ kind: "settings" });
    expect(chooseCompanyMenuItem("menu:connections")).toEqual({ kind: "connections" });
    expect(chooseCompanyMenuItem("heading:teams")).toEqual({ kind: "none" });
  });
});

describe("91-D Characters tab row states", () => {
  it("Working is sky blue; Waiting amber; Stuck red; Ready, Off and Unknown have no dot", () => {
    expect(STATUS_DOT_COLOR.Working).toBe("#0ea5e9");
    expect(STATUS_DOT_COLOR["Waiting on you"]).toBe("#f59e0b");
    expect(STATUS_DOT_COLOR.Stuck).toBe("#ef4444");
    expect(STATUS_DOT_COLOR.Ready).toBeNull();
    expect(STATUS_DOT_COLOR.Off).toBeNull();
  });

  it("counts waiting-on-you and stuck rows in the amber number", () => {
    expect(
      attentionCount([
        { status: "Waiting on you" },
        { status: "Stuck" },
        { status: "Working" },
        { status: "Ready" },
        { status: "Off" },
      ]),
    ).toBe(2);
  });

  it("says each state in words under the name", () => {
    const now = Date.parse("2026-11-19T12:00:00Z");
    const task = { title: "Cutting the reel", state: "in-progress", waitingOn: null };
    expect(characterRowText(agent({ execution: "running", current: task }), now)).toBe(
      "Now: Cutting the reel",
    );
    expect(
      characterRowText(
        agent({ humanWait: { reason: "launch wording", inboxItemId: "i", projectId: "p" } }),
        now,
      ),
    ).toBe("Waiting on you: launch wording");
    expect(
      characterRowText(
        agent({ problem: { reason: "sign-in refused", incidentId: "x", projectId: "p" } }),
        now,
      ),
    ).toBe("Stuck: sign-in refused");
    expect(characterRowText(agent({ lastActiveAt: "2026-11-19T10:00:00Z" }), now)).toBe(
      "Idle · last moved 2h ago",
    );
    expect(characterRowText(agent({ lifecycle: "off" }), now)).toBe("Off");
  });

  it("gives each character a steady round picture colour", () => {
    expect(avatarColor({ name: "Ana" })).toBe(avatarColor({ name: "Ana" }));
    expect(avatarColor({ name: "Ana", look: { family: 1, shape: 0 } })).toBe(
      avatarColor({ name: "Bo", look: { family: 1, shape: 3 } }),
    );
  });
});

describe("91-E Agents tab", () => {
  it("lists running agents with their character's picture and leaves ephemeral hires out", () => {
    const rows = agentTabRows([
      agent({
        name: "Ana",
        threadId: "thread-ana",
        runningAgents: [
          { id: "run-1", name: "Check the launch page links" },
          { id: "run-2", name: "  " },
        ],
      }),
      agent({
        name: "Bo",
        threadId: "thread-bo",
        runningAgents: [{ id: "run-3", name: "Review captions" }],
      }),
      agent({
        name: "Hire",
        threadId: "thread-hire",
        ephemeral: true,
        runningAgents: [{ id: "run-4", name: "x" }],
      }),
      agent({ name: "Cy", threadId: "thread-cy" }),
    ]);
    expect(rows).toEqual([
      {
        id: "run-1",
        name: "Check the launch page links",
        characterName: "Ana",
        characterInitial: "A",
        characterThreadId: "thread-ana",
      },
      {
        id: "run-2",
        name: "Agent",
        characterName: "Ana",
        characterInitial: "A",
        characterThreadId: "thread-ana",
      },
      {
        id: "run-3",
        name: "Review captions",
        characterName: "Bo",
        characterInitial: "B",
        characterThreadId: "thread-bo",
      },
    ]);
  });

  it("counts a run once", () => {
    const twice = agent({ runningAgents: [{ id: "run-1", name: "Same" }] });
    expect(agentTabRows([twice, twice])).toHaveLength(1);
  });
});

describe("91-F Chats tab", () => {
  const projects = [
    { environmentId: "env-1", id: "p-1", title: "Recipe app" },
    { environmentId: "env-1", id: "p-scratch", title: "Scratch 7", scratch: true },
  ];
  const threads = [
    {
      environmentId: "env-1",
      id: "t-1",
      projectId: "p-1",
      title: "Ideas for the spring menu",
      archivedAt: null,
    },
    {
      environmentId: "env-1",
      id: "t-2",
      projectId: "p-scratch",
      title: "Try a darker logo",
      archivedAt: null,
    },
    {
      environmentId: "env-1",
      id: "t-3",
      projectId: "p-1",
      title: "Old chat",
      archivedAt: "2026-11-01T00:00:00Z",
    },
  ];

  it("marks scratch-project chats No project", () => {
    expect(chatProjectLabel({ title: "Scratch 7", scratch: true })).toBe(NO_PROJECT_LABEL);
    expect(chatProjectLabel({ title: "Recipe app" })).toBe("Recipe app");
    expect(NO_PROJECT_LABEL).toBe("No project");
  });

  it("puts pinned chats on top, with their project, and skips archived or missing ones", () => {
    const rows = pinnedChatRows(
      [chat("t-2"), project, chat("t-3"), chat("t-1"), chat("t-gone"), vaultScreen],
      threads,
      projects,
    );
    expect(rows.map((row) => [row.threadId, row.title, row.projectLabel])).toEqual([
      ["t-2", "Try a darker logo", "No project"],
      ["t-1", "Ideas for the spring menu", "Recipe app"],
    ]);
  });

  it("shows a running meeting as a row and counts the unread ones", () => {
    const summary = meetingsSummary([
      { id: "m-1", project_id: "p-1", title: "Launch plan", state: "open", unread: true },
      { id: "m-2", project_id: "p-1", title: "Last week", state: "closed", unread: false },
      { id: "m-1", project_id: "p-1", title: "Launch plan", state: "open", unread: true },
    ]);
    expect(summary).toEqual({
      unread: 1,
      total: 2,
      running: [{ id: "m-1", projectId: "p-1", title: "Launch plan" }],
    });
    expect(unreadBadge(0)).toBe("");
    expect(unreadBadge(1)).toBe("1");
  });
});

describe("91-G company page", () => {
  const bookmarks: Bookmark[] = [
    chat("t-1"),
    project,
    vaultScreen,
    chat("t-2"),
    { ...project, projectKey: "p-2", label: "Newsletter" },
  ];

  it("lists Pinned projects and vault screens: count before equals count after", () => {
    const before = bookmarks.filter((bookmark) => bookmark.kind !== "chat");
    const after = pinnedRows(bookmarks);
    expect(before).toHaveLength(3);
    expect(after).toHaveLength(before.length);
    expect(after.map((row) => row.label)).toEqual(["Recipe app", "ActAs › Logins", "Newsletter"]);
  });

  it("opens each pinned row where it opened before", () => {
    expect(bookmarkRoute(project)).toEqual({
      name: "Home",
      params: {
        screen: "Company",
        params: {
          screen: "CompanyHome",
          params: { tab: "chats", environmentId: "env-1", projectKey: "p-1" },
        },
      },
    });
    const vault = bookmarkRoute(vaultScreen);
    expect(vault.name).toBe("Home");
    expect(vault.params.screen).toBe("Company");
    expect(vault.params.params?.screen).toBe("ExtensionScreen");
  });

  it("holds rules, meetings, messages, Skills and Settings under the search field", () => {
    expect(COMPANY_PAGE_ROWS.map((row) => [row.title, row.target])).toEqual([
      ["Rules the company follows", "Rules"],
      ["Meetings", "Meetings"],
      ["Messages", "Board"],
      ["Skills", "Skills"],
      ["Settings", "settings"],
    ]);
  });
});

describe("91-H Chat button", () => {
  const exists = (known: string[]) => (chat: { threadId: string }) => known.includes(chat.threadId);

  it("goes back to the chat last open", () => {
    const last = { environmentId: "env-1", threadId: "t-1" };
    expect(chatTabTarget(last, exists(["t-1"]))).toEqual({ kind: "chat", chat: last });
  });

  it("opens the Chats tab when there is no last chat or it is gone", () => {
    expect(chatTabTarget(null, exists(["t-1"]))).toEqual({ kind: "chats-tab" });
    expect(chatTabTarget({ environmentId: "env-1", threadId: "t-9" }, exists(["t-1"]))).toEqual({
      kind: "chats-tab",
    });
  });

  it("keeps only a well-formed saved chat", () => {
    expect(sanitizeLastChat({ environmentId: "env-1", threadId: "t-1", extra: 1 })).toEqual({
      environmentId: "env-1",
      threadId: "t-1",
    });
    expect(sanitizeLastChat({ environmentId: "env-1" })).toBeNull();
    expect(sanitizeLastChat("t-1")).toBeNull();
  });
});

describe("91-I old links land on their new place", () => {
  const land = (path: string) => {
    const resolved = resolveTurnlessPath(rewriteLegacyPath(path));
    return resolved && { tab: resolved.tab, screen: resolved.screen, params: resolved.params };
  };

  it("the old Agents (Team) page lands on the Characters tab, never the Agents tab", () => {
    expect(land("/team/env-1")).toEqual({
      tab: "Company",
      screen: "CompanyHome",
      params: { tab: "characters", environmentId: "env-1" },
    });
    expect(land("/team")).toMatchObject({ screen: "CompanyHome", params: { tab: "characters" } });
  });

  it("the old first page lands on the Inbox", () => {
    // The old Turnless tab's first page was at the root; the root is the Inbox now.
    expect(land("/")).toEqual({ tab: "Inbox", screen: "InboxHome", params: {} });
  });

  it("Chats keeps its project", () => {
    expect(land("/chats?projectKey=p-1")).toEqual({
      tab: "Company",
      screen: "CompanyHome",
      params: { tab: "chats", projectKey: "p-1" },
    });
  });

  it("To-dos and Outcomes land under Issues", () => {
    expect(land("/todo/env-1")).toEqual({
      tab: "Issues",
      screen: "Todo",
      params: { environmentId: "env-1" },
    });
    expect(land("/outcomes/env-1")).toEqual({
      tab: "Issues",
      screen: "Outcomes",
      params: { environmentId: "env-1" },
    });
  });

  it("Meetings, a meeting and Messages land on the company's stack", () => {
    expect(land("/meetings/env-1")).toEqual({
      tab: "Company",
      screen: "Meetings",
      params: { environmentId: "env-1" },
    });
    expect(land("/meeting/env-1/p-1/m-1/Launch")).toEqual({
      tab: "Company",
      screen: "MeetingChat",
      params: { environmentId: "env-1", projectId: "p-1", meetingId: "m-1", title: "Launch" },
    });
    expect(land("/board/env-1")).toEqual({
      tab: "Company",
      screen: "Board",
      params: { environmentId: "env-1" },
    });
  });

  it("the old pins page lands on the company page; the old vault list under Settings", () => {
    expect(land("/bookmarks")).toEqual({ tab: "Company", screen: "CompanyPage", params: {} });
    expect(land("/extensions")).toEqual({ tab: "Settings", screen: "SettingsActAs", params: {} });
    expect(land("/extensions/env-1/actas/logins")).toEqual({
      tab: "Company",
      screen: "ExtensionScreen",
      params: { environmentId: "env-1", extension: "actas", screen: "logins" },
    });
  });

  it("every old link path lands on a screen, and none on the Agents tab", () => {
    const oldLinks = [
      "/",
      "/chats",
      "/team/env-1",
      "/todo/env-1",
      "/outcomes/env-1",
      "/meetings/env-1",
      "/meeting/env-1/p-1/m-1/Launch",
      "/board/env-1",
      "/bookmarks",
      "/extensions",
      "/extensions/env-1/actas/logins",
    ];
    for (const link of oldLinks) {
      const landed = land(link);
      expect(landed, link).not.toBeNull();
      expect(landed?.params.tab, link).not.toBe("agents");
    }
  });

  it("leaves new and unrelated paths alone", () => {
    expect(rewriteLegacyPath("/company?tab=agents")).toBe("/company?tab=agents");
    expect(rewriteLegacyPath("/threads/env-1/t-1")).toBe("/threads/env-1/t-1");
    expect(rewriteLegacyPath("/secret/env-1")).toBe("/secret/env-1");
    expect(land("/company?tab=agents")).toEqual({
      tab: "Company",
      screen: "CompanyHome",
      params: { tab: "agents" },
    });
  });
});
