import { act, type ReactElement, type ReactNode } from "react";
import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vite-plus/test";
import { HumanFeedProvider } from "./HumanFeed";
import { feedAnchor, nativeAnchor } from "./Inbox.logic";
import { SidebarTeamDetail, sidebarTeamProjectItems, sidebarTeamTopStatus } from "./SidebarTeam";
import { agent, snapshot, target } from "./human.test-fixtures";
import type { HumanAgent, HumanReadState, HumanTaskRef } from "./ports";
import {
  groupTeamThreadsByProject,
  needsYou,
  sidebarCharacters,
  sidebarTeamIndex,
  withNativeWait,
  sidebarTeamRow,
  sortNeedsYou,
  teamThreadKey,
} from "./SidebarTeam.logic";

const task = (title: string, extra: Partial<HumanTaskRef> = {}): HumanTaskRef => ({
  environmentId: "test-host",
  projectId: "test-app",
  id: title,
  title,
  projectName: "Test app",
  state: "in-progress",
  ...extra,
});
const fix = {
  target: { ...target, id: "restart" },
  actionId: "restart-session",
  label: "Restart",
};
const stuck: HumanAgent = {
  ...agent,
  id: "stuck",
  problem: { reason: "Idle 40m with 2 tasks queued. Its session stopped.", fix },
};
const ready = (read: HumanReadState) => read;

describe("sidebarTeamRow", () => {
  it("carries a stuck agent's instruction when there's no automatic Fix", () => {
    const row = sidebarTeamRow(
      {
        ...agent,
        problem: {
          reason: "Claude Code is signed out.",
          fix: null,
          instruction: "Sign in to Claude again in Settings › Accounts.",
        },
      },
      false,
    );
    expect(row).toMatchObject({
      state: "Stuck",
      detail: { tone: "stuck", text: "Claude Code is signed out." },
      fix: null,
      instruction: "Sign in to Claude again in Settings › Accounts.",
    });
  });
  const wait = { reason: "What should we do first?", inboxTarget: { ...target, id: "q" } };
  it("agrees with the Inbox: a running agent with a question waits on you", () => {
    const row = sidebarTeamRow(
      { ...agent, execution: "running", current: null, humanWait: wait },
      false,
    );
    expect(row?.state).toBe("Waiting on you");
  });
  it("folds an off agent into Off even when its execution is unknown", () => {
    expect(sidebarTeamRow({ ...agent, execution: "unknown", lifecycle: "off" }, false)?.state).toBe(
      "Off",
    );
  });
  it("shows a waiting agent with unknown execution as waiting on you", () => {
    const row = sidebarTeamRow({ ...agent, execution: "unknown", humanWait: wait }, false);
    expect(row?.state).toBe("Waiting on you");
    expect(row?.unknown).toBe(false);
  });
  it("ticks what a working agent last finished so it doesn't read as current", () => {
    const row = sidebarTeamRow(
      {
        ...agent,
        execution: "running",
        current: null,
        lastResult: { title: "Write a README", result: null, at: "2026-10-08T10:00:00Z" },
      },
      false,
    );
    expect(row?.detail).toEqual({ tone: "muted", text: "✓ Write a README" });
  });
  it("shows the current task and how many follow while working", () => {
    const row = sidebarTeamRow(
      {
        ...agent,
        execution: "running",
        current: task("Build"),
        next: task("Ship"),
        queuedCount: 2,
      },
      false,
    );
    expect(row?.state).toBe("Working");
    expect(row?.detail).toEqual({ tone: "default", text: "Build" });
    expect(row?.queuedAfterNow).toBe(2);
    expect(row?.nextTitle).toBe("Ship");
  });
  it("names what a waiting task waits on", () => {
    const row = sidebarTeamRow(
      {
        ...agent,
        current: task("Close signup", { state: "waiting", waitingOn: "Security review" }),
      },
      false,
    );
    expect(row?.detail.text).toBe("Close signup · waiting on Security review");
  });
  it("shows Next, a wait reason or the last result when idle", () => {
    expect(sidebarTeamRow({ ...agent, next: task("Ship") }, false)?.detail.text).toBe("Next: Ship");
    expect(
      sidebarTeamRow(
        { ...agent, next: task("Ship"), waitReason: "Waiting for quota until 18:00." },
        false,
      )?.detail,
    ).toEqual({ tone: "muted", text: "Waiting for quota until 18:00." });
    expect(sidebarTeamRow(agent, false)?.detail).toEqual({
      tone: "muted",
      text: "Idle",
      idle: true,
    });
    expect(
      sidebarTeamRow(
        {
          ...agent,
          lastResult: { title: "Ship", result: "Shipped to staging.", at: "2026-10-01T00:00:00Z" },
        },
        false,
      )?.detail,
    ).toEqual({ tone: "muted", text: "✓ Ship" });
  });
  it("gives a stuck agent its plain reason and fix, but never a fix from a stale read", () => {
    const fresh = sidebarTeamRow(stuck, false);
    expect(fresh?.state).toBe("Stuck");
    expect(fresh?.detail).toEqual({ tone: "stuck", text: stuck.problem!.reason });
    expect(fresh?.fix).toBe(fix);
    expect(sidebarTeamRow(stuck, true)?.fix).toBeNull();
  });
  it("links a waiting agent to its Inbox item", () => {
    const waiting = snapshot.agents.find((a) => a.id === "waiting")!;
    const row = sidebarTeamRow(waiting, false);
    expect(row?.state).toBe("Waiting on you");
    expect(row?.detail.text).toBe("Choose the report format");
    expect(row?.inboxAnchor).toBe(feedAnchor(target));
  });
  it("keeps an agent with unknown execution in Team as a neutral row", () => {
    const row = sidebarTeamRow({ ...agent, execution: "unknown" }, false);
    expect(row?.unknown).toBe(true);
    expect(row?.detail).toEqual({ tone: "muted", text: "" });
  });
});

describe("sidebarTeamIndex", () => {
  it("joins agents to sidebar rows by scoped thread key", () => {
    const index = sidebarTeamIndex({ status: "ready", snapshot });
    expect(index.get(teamThreadKey("test-host", "working"))?.state).toBe("Working");
    expect(index.get(teamThreadKey("test-host", "stuck"))?.state).toBe("Stuck");
    expect(index.get(teamThreadKey("other-host", "working"))).toBeUndefined();
    // Same snapshot, same index: rows can read it cheaply on every render.
    expect(sidebarTeamIndex({ status: "ready", snapshot })).toBe(index);
  });
  it("has no team rows before the first read, so the sidebar stays T3's", () => {
    expect(sidebarTeamIndex({ status: "loading" }).size).toBe(0);
    expect(sidebarTeamIndex({ status: "unavailable", reason: "Offline" }).size).toBe(0);
  });
  it("keeps the last known team when a read fails, without fixes", () => {
    const withFix = { ...snapshot, agents: [stuck] };
    const index = sidebarTeamIndex(
      ready({ status: "unavailable", reason: "Offline", previous: withFix }),
    );
    const row = index.get(teamThreadKey("test-host", "stuck"));
    expect(row?.stale).toBe(true);
    expect(row?.fix).toBeNull();
    expect(
      sidebarTeamIndex({ status: "ready", snapshot: withFix }).get(
        teamThreadKey("test-host", "stuck"),
      )?.fix,
    ).toBe(fix);
  });
});

describe("Inbox ordering", () => {
  it("selects stuck and waiting agents only", () => {
    const index = sidebarTeamIndex({ status: "ready", snapshot });
    const attention = snapshot.agents
      .map((a) => a.id)
      .filter((id) => needsYou(index.get(teamThreadKey("test-host", id))));
    expect(attention.toSorted()).toEqual(["stuck", "waiting"]);
    expect(needsYou(undefined)).toBe(false);
  });
  it("puts Stuck before Waiting on you and otherwise keeps sidebar order", () => {
    const rows = new Map([
      [
        "a",
        sidebarTeamRow({ ...agent, id: "a", humanWait: snapshot.agents[2]!.humanWait }, false)!,
      ],
      ["b", sidebarTeamRow({ ...stuck, id: "b" }, false)!],
      [
        "c",
        sidebarTeamRow({ ...agent, id: "c", humanWait: snapshot.agents[2]!.humanWait }, false)!,
      ],
      ["d", sidebarTeamRow({ ...stuck, id: "d" }, false)!],
    ]);
    expect(sortNeedsYou(["a", "b", "c", "d"], (id) => rows.get(id))).toEqual(["b", "d", "a", "c"]);
  });
});

describe("row rendering for the Characters tab", () => {
  // Waiting rows render a router Link; no routes are matched or loaded.
  const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
  const renderRow = (row: NonNullable<ReturnType<typeof sidebarTeamRow>>, inbox = false) =>
    renderToStaticMarkup(
      <RouterContextProvider router={router}>
        <HumanFeedProvider>
          <SidebarTeamDetail row={row} waitingOpensInbox={inbox} />
        </HumanFeedProvider>
      </RouterContextProvider>,
    );
  it("#90-K1 a waiting row has Open, which goes to its question in the Inbox", () => {
    const row = sidebarTeamRow(
      { ...agent, id: "a", humanWait: snapshot.agents[2]!.humanWait },
      false,
    )!;
    expect(renderRow(row, true)).toContain('href="/inbox#');
    expect(renderRow(row, true)).toContain("Open");
    // The older sidebar's Open opens the character's chat.
    expect(renderRow(row, false)).not.toContain('href="/inbox');
  });
  it("#90-K2 an idle row says idle and when it last moved", () => {
    const row = sidebarTeamRow(agent, false)!;
    expect(row.detail).toMatchObject({ idle: true });
    expect(renderRow(row)).toMatch(/Idle · /);
  });
});

describe("row rendering", () => {
  const render = (row: NonNullable<ReturnType<typeof sidebarTeamRow>>) =>
    renderToStaticMarkup(
      <HumanFeedProvider>
        <SidebarTeamDetail row={row} />
      </HumanFeedProvider>,
    );
  it("uses plain state labels with T3's status hues", () => {
    expect(sidebarTeamTopStatus(sidebarTeamRow(stuck, false)!, false)).toMatchObject({
      label: "Stuck",
      icon: "stuck",
    });
    expect(
      sidebarTeamTopStatus(sidebarTeamRow({ ...agent, execution: "running" }, false)!, false)
        .className,
    ).toContain("text-sky-600");
  });
  it("shows the next count on a working row", () => {
    const html = render(
      sidebarTeamRow(
        {
          ...agent,
          execution: "running",
          current: task("Build"),
          next: task("Ship"),
          queuedCount: 3,
        },
        false,
      )!,
    );
    expect(html).toContain("Build");
    expect(html).toContain("+3 next");
    // The next task's title is in a hover tooltip on the count.
    expect(html).toContain('data-slot="tooltip-trigger"');
  });
  it("offers no fix without a connected action handler", () => {
    const html = render(sidebarTeamRow(stuck, false)!);
    expect(html).toContain("Its session stopped.");
    expect(html).not.toContain("Restart");
  });
  it("keeps a stuck reason's recorded code behind the reason, a hover away", () => {
    const html = render(
      sidebarTeamRow(
        { ...stuck, problem: { ...stuck.problem!, raw: "turnless-server-connecting" } },
        false,
      )!,
    );
    expect(html).toContain("Its session stopped.");
    expect(html).toContain('data-slot="tooltip-trigger"');
    expect(html).not.toContain("turnless-server-connecting");
  });
  it("never shows protocol words", () => {
    for (const a of snapshot.agents) {
      const row = sidebarTeamRow(a, false);
      // Waiting rows render a router Link to the Inbox; covered in the browser preview.
      if (!row || row.state === "Waiting on you") continue;
      expect(render(row)).not.toMatch(/receipt|revision|claim|disposition|fingerprint/i);
    }
  });
});

describe("native waits in the sidebar", () => {
  const shell = (extra: object) => ({
    environmentId: "test-host",
    id: "builder",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    ...extra,
  });
  it("shows a running agent with a pending approval as waiting on you, linked to its Inbox card", () => {
    const row = withNativeWait(
      sidebarTeamRow({ ...agent, execution: "running", current: task("Build") }, false)!,
      shell({ hasPendingApprovals: true }),
    );
    expect(row?.state).toBe("Waiting on you");
    expect(row?.detail).toEqual({ tone: "waiting", text: "Waiting for your approval" });
    expect(row?.inboxAnchor).toBe(nativeAnchor("test-host", "builder"));
  });
  it("keeps Stuck and Off, and leaves rows without a pending request unchanged", () => {
    const stuckRow = sidebarTeamRow(stuck, false)!;
    expect(withNativeWait(stuckRow, shell({ hasPendingUserInput: true }))).toBe(stuckRow);
    const ready = sidebarTeamRow(agent, false)!;
    expect(withNativeWait(ready, shell({}))).toBe(ready);
    expect(withNativeWait(undefined, shell({ hasPendingApprovals: true }))).toBeUndefined();
  });
});

describe("sidebar fix after a refusal", () => {
  it("carries the offering snapshot so a refused fix waits for a fresh offer", () => {
    const index = sidebarTeamIndex({
      status: "ready",
      snapshot: { ...snapshot, agents: [stuck] },
    });
    expect(index.get(teamThreadKey("test-host", "stuck"))?.offeredAt).toBe(snapshot.capturedAt);
  });
});

describe("sidebar characters", () => {
  const recent = "2026-11-13T11:00:00.000Z";
  const old = "2026-11-10T11:00:00.000Z";
  const seat = (id: string, extra: Partial<HumanAgent> = {}): HumanAgent => ({
    ...agent,
    id,
    name: id,
    lastActiveAt: recent,
    openTasks: 0,
    lastTurnAt: recent,
    ...extra,
  });
  const threads = [
    { id: "lead", agent: seat("lead", { group: "Direction" }) },
    { id: "film", agent: seat("film", { group: "Audience", lastTurnAt: old }) },
    { id: "social", agent: seat("social", { group: "Audience" }) },
    { id: "retired", agent: seat("retired", { group: "Audience", lifecycle: "off" }) },
    { id: "one-shot", agent: seat("one-shot", { group: "Audience", ephemeral: true }) },
    { id: "loose", agent: seat("loose", { lastTurnAt: old }) },
    { id: "asking", agent: seat("asking", { lastTurnAt: old }) },
  ];
  const rowOf = (thread: (typeof threads)[number]) => {
    const row = sidebarTeamRow(thread.agent, false) ?? undefined;
    return thread.id === "asking"
      ? withNativeWait(row, {
          environmentId: "test-host",
          id: "asking",
          hasPendingApprovals: true,
          hasPendingUserInput: false,
        })
      : row;
  };
  const ids = (list: ReadonlyArray<{ id: string }>) => list.map((thread) => thread.id);

  it("lists characters flat in the given order, without stopped or ephemeral ones", () => {
    // No headings and nothing folded: an asleep character keeps its own row.
    expect(ids(sidebarCharacters(threads, rowOf))).toEqual([
      "lead",
      "film",
      "social",
      "loose",
      "asking",
    ]);
  });
});

describe("Team project groups", () => {
  const example = { key: "repo:example/example", label: "example/example" };
  const northwind = { key: "repo:example/northwind", label: "northwind" };
  // Worktrees A and B of one repository share a logical project; C is another.
  const groupByProject = { A: example, B: example, C: northwind };
  type TeamThread = { id: string; title: string; project: keyof typeof groupByProject };
  const thread = (title: string, project: TeamThread["project"]): TeamThread => ({
    id: title,
    title,
    project,
  });
  const groupOf = (team: TeamThread) => groupByProject[team.project];
  // Team sorts by title, so the two example worktrees alternate.
  const team = [
    thread("ActAs Owner", "B"),
    thread("Shop Owner", "A"),
    thread("Example Browser", "B"),
    thread("Infrastructure", "A"),
  ];
  const spanningTeam = [...team, thread("Northwind Lead", "C")];

  it("puts a repository's worktrees in one group, rows in title order", () => {
    expect(
      groupTeamThreadsByProject(team, groupOf).map((group) => [
        group.key,
        group.threads.map((row) => row.title),
      ]),
    ).toEqual([[example.key, team.map((row) => row.title)]]);
  });

  it("gives each logical project one group with a unique key, sorted by label", () => {
    const groups = groupTeamThreadsByProject(spanningTeam, groupOf);
    expect(groups.map((group) => group.label)).toEqual(["example/example", "northwind"]);
    expect(new Set(groups.map((group) => group.key)).size).toBe(groups.length);
  });

  /** The sidebar list's order: Inbox, Team by project, then chats. */
  function SidebarList(props: {
    team: ReadonlyArray<TeamThread>;
    scope: "all" | "northwind";
    needsYou: ReadonlyArray<string>;
  }) {
    const visible = props.scope === "all" ? props.team : [];
    const renderRow = (row: TeamThread) => <li key={`${row.id}:card`}>{row.title}</li>;
    const items: ReactNode[] = [];
    const waiting = visible.filter((row) => props.needsYou.includes(row.title));
    if (waiting.length > 0) items.push(<li key="needs-you-header">Inbox</li>);
    items.push(...waiting.map(renderRow));
    const rest = visible.filter((row) => !props.needsYou.includes(row.title));
    if (rest.length > 0) items.push(<li key="team-header">Team</li>);
    items.push(...sidebarTeamProjectItems(rest, groupOf, renderRow));
    for (const chat of props.scope === "all" ? ["c1", "c2", "c3"] : ["m1", "m2"])
      items.push(<li key={chat}>{chat}</li>);
    return <ul>{items}</ul>;
  }

  it.each([
    { team, expectedInAll: 0 },
    { team: spanningTeam, expectedInAll: 2 },
  ])(
    "leaves no stale headings behind as the scope and the Inbox change ($expectedInAll headings)",
    ({ team, expectedInAll }) => {
      const errors: string[] = [];
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation((...args) => void errors.push(args.map(String).join(" ")));
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      let renderer: ReactTestRenderer | undefined;
      // Rendered host nodes, including any React lost track of.
      const headings = (target: ReactTestRenderer) =>
        JSON.stringify(target.toJSON()).split('"sidebar-group-header"').length - 1;
      const freshHeadings = (list: ReactElement) => {
        let fresh: ReactTestRenderer | undefined;
        act(() => void (fresh = create(list)));
        const count = headings(fresh!);
        act(() => fresh!.unmount());
        return count;
      };
      const steps = [
        { scope: "all", needsYou: [], expected: expectedInAll },
        { scope: "northwind", needsYou: [], expected: 0 },
        { scope: "all", needsYou: [], expected: expectedInAll },
        { scope: "all", needsYou: ["Infrastructure"], expected: expectedInAll },
        { scope: "all", needsYou: [], expected: expectedInAll },
        { scope: "northwind", needsYou: [], expected: 0 },
        { scope: "all", needsYou: [], expected: expectedInAll },
      ] as const;
      try {
        for (const step of steps) {
          const list = <SidebarList team={team} scope={step.scope} needsYou={step.needsYou} />;
          act(() => {
            if (renderer) renderer.update(list);
            else renderer = create(list);
          });
          // An update leaves exactly what a fresh mount shows: nothing stale.
          expect(headings(renderer!)).toBe(freshHeadings(list));
          expect(headings(renderer!)).toBe(step.expected);
        }
        expect(errors.filter((error) => error.includes("same key"))).toEqual([]);
      } finally {
        act(() => renderer?.unmount());
        consoleError.mockRestore();
        vi.unstubAllGlobals();
      }
    },
  );
});
