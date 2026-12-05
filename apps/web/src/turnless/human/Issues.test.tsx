import type { TurnlessIssueRow } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { IssueDetailView, IssueListView } from "./Issues";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params,
    title,
    children,
  }: {
    to: string;
    params: Record<string, string>;
    title?: string;
    children: unknown;
  }) => (
    <a href={to.replace(/\$(\w+)/g, (_, key: string) => params[key] ?? "")} data-hint={title}>
      {children as never}
    </a>
  ),
}));
let browserFeed: unknown;
vi.mock("./BrowserFeed", () => ({ useSidebarBrowser: () => browserFeed }));
vi.mock("../../components/ChatMarkdown", () => ({ default: () => null }));
vi.mock("../../components/ui/input", () => ({ Input: () => <input /> }));
vi.mock("../../components/ui/skeleton", () => ({ Skeleton: () => null }));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => null }));
vi.mock("../../state/turnlessHuman", () => ({ turnlessHumanEnvironment: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => () => null }));
vi.mock("./CompanyScope", () => ({ useCompanyScope: () => null }));
vi.mock("./IssueFeed", () => ({ useIssueList: () => null }));
vi.mock("./TurnlessPage", () => ({
  PageEmpty: ({ title }: { title: string }) => <p>{title}</p>,
  StaleLine: () => null,
  TurnlessPage: ({ children }: { children: unknown }) => <main>{children as never}</main>,
}));

const now = Date.parse("2026-11-05T12:00:00.000Z");
const issue: TurnlessIssueRow = {
  number: 7,
  id: "turnless-issue:7",
  title: "Stripe Card target_changed",
  state: "open",
  owner: "native-coder",
  ownerName: "Coder 3",
  opener: "opener",
  openerName: "Acme Owner",
  rank: 1,
  duplicateOf: null,
  openedAt: "2026-11-05T10:00:00.000Z",
  updatedAt: "2026-11-05T11:00:00.000Z",
  closedAt: null,
  comments: 2,
};
const noop = () => {};

it("lists issues with number, title, owner, opener, rank and comment count, and tab counts", () => {
  const html = renderToStaticMarkup(
    <IssueListView
      list={{
        status: "ready",
        issues: [
          issue,
          { ...issue, number: 8, id: "b", owner: null, ownerName: null, rank: null, comments: 0 },
        ],
        open: 2,
        closed: 4,
      }}
      state="open"
      search=""
      onState={noop}
      onSearch={noop}
      onRefresh={noop}
      now={now}
    />,
  );
  expect(html).toContain('href="/issues/7"');
  expect(html).toContain(">#7<");
  expect(html).toContain("Stripe Card target_changed");
  expect(html).toContain("Coder 3");
  expect(html).toContain("Unassigned");
  expect(html).toContain("Coder 3 · opened by Acme Owner");
  expect(html).toContain('aria-label="Rank 1"');
  expect(html).toContain('aria-label="2 comments"');
  expect(html).toMatch(/Closed.*4/s);
});

it("shows an empty open tab plainly", () => {
  const html = renderToStaticMarkup(
    <IssueListView
      list={{ status: "ready", issues: [], open: 0, closed: 0 }}
      state="open"
      search=""
      onState={noop}
      onSearch={noop}
      onRefresh={noop}
      now={now}
    />,
  );
  expect(html).toContain("No open issues");
});

it("shows the header, body and a timeline with the duplicate link on both issues", () => {
  const render = (text: string) => <div className="md">{text}</div>;
  const closed = renderToStaticMarkup(
    <IssueDetailView
      now={now}
      renderBody={render}
      issue={{
        ...issue,
        number: 8,
        state: "closed",
        duplicateOf: 7,
        closedAt: "2026-11-05T11:30:00.000Z",
        body: "Card **fails**",
        closedBy: "lead",
        duplicates: [],
        events: [
          {
            id: "e1",
            kind: "assign",
            actor: "lead",
            actorName: "Lead",
            body: "assigned Coder 3 and ranked 1",
            createdAt: "2026-11-05T10:30:00.000Z",
            owner: "native-coder",
            rank: 1,
          },
          {
            id: "e2",
            kind: "comment",
            actor: "coder",
            actorName: "Coder 3",
            body: "Same as #7",
            createdAt: "2026-11-05T11:00:00.000Z",
          },
          {
            id: "e3",
            kind: "close",
            actor: "lead",
            actorName: "Lead",
            body: "Duplicate",
            createdAt: "2026-11-05T11:30:00.000Z",
            duplicateOf: 7,
          },
        ],
      }}
    />,
  );
  expect(closed).toContain("Closed");
  expect(closed).toContain("opened by Acme Owner · owner Coder 3");
  expect(closed).toContain('<div class="md">Card **fails**</div>');
  expect(closed).toContain("assigned Coder 3 and ranked 1");
  expect(closed).toContain("Same as #7");
  expect(closed).toContain('closed this as a duplicate of <a href="/issues/7">#7</a>');
  expect(closed.match(/href="\/issues\/7"/g)?.length).toBe(2);
  const kept = renderToStaticMarkup(
    <IssueDetailView
      now={now}
      renderBody={render}
      issue={{
        ...issue,
        body: "b",
        closedBy: null,
        duplicates: [8],
        events: [
          {
            id: "k",
            kind: "duplicate",
            actor: "lead",
            actorName: "Lead",
            body: "#8 was closed as a duplicate of this issue",
            createdAt: "2026-11-05T11:30:00.000Z",
            duplicate: 8,
          },
        ],
      }}
    />,
  );
  expect(kept).toContain("Open");
  expect(kept).toContain("rank 1");
  expect(kept.match(/href="\/issues\/8"/g)?.length).toBe(2);
});

it("groups the list by outcome with a stage chip, and keeps No outcome last", () => {
  const outcome = {
    number: 1,
    id: "turnless-outcome:1",
    title: "First paying team",
    measure: "1 paid seat",
    state: "active" as const,
    owner: "native-lead",
    ownerName: "Lead",
    createdBy: "native-lead",
    createdByName: "Lead",
    createdAt: "2026-11-05T09:00:00.000Z",
    updatedAt: "2026-11-05T09:00:00.000Z",
    open: 1,
    closed: 2,
  };
  const working = { ...issue, outcome: 1, stage: "working" as const, openWork: 2 };
  const loose = { ...issue, number: 8, id: "b", stage: "waiting" as const, openWork: 1 };
  const html = renderToStaticMarkup(
    <IssueListView
      list={{
        status: "ready",
        issues: [working, loose],
        open: 2,
        closed: 2,
        groups: [
          { key: outcome.id, outcome, issues: [working] },
          {
            key: "turnless-outcome:2",
            outcome: { ...outcome, number: 2, id: "turnless-outcome:2", title: "Quiet one", open: 0 },
            issues: [],
          },
          { key: "none", outcome: null, issues: [loose] },
        ],
      }}
      state="open"
      search=""
      onState={noop}
      onSearch={noop}
      onRefresh={noop}
      now={now}
    />,
  );
  expect(html).toContain('aria-label="Outcome: First paying team"');
  expect(html).toContain("1 paid seat · Lead · 1 open · 2 closed");
  expect(html).toContain('aria-label="Stage Working"');
  expect(html).toContain("Working · 2");
  expect(html).toContain("Waiting on you · 1");
  expect(html).toContain("No open items move this yet.");
  const order = ["First paying team", "Quiet one", 'aria-label="No outcome"'].map((text) =>
    html.indexOf(text),
  );
  expect(order.every((at) => at >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(html.indexOf('href="/issues/7"')).toBeLessThan(html.indexOf("Quiet one"));
  expect(html.indexOf('href="/issues/8"')).toBeGreaterThan(html.indexOf('aria-label="No outcome"'));
});

it("shows the item fields, its work and the self-writing timeline", () => {
  const render = (text: string) => <div className="md">{text}</div>;
  const html = renderToStaticMarkup(
    <IssueDetailView
      now={now}
      renderBody={render}
      issue={{
        ...issue,
        state: "closed",
        closedAt: "2026-11-05T11:30:00.000Z",
        outcome: 1,
        method: { name: "ship-check", version: "2" },
        stage: "closed",
        openWork: 0,
        body: "b",
        closedBy: "lead",
        duplicates: [],
        wanted: "Cards charge once",
        doneMeans: "A live charge clears",
        outcomeTitle: "First paying team",
        proof: "Charge ch_1 cleared",
        events: [
          {
            id: "e1",
            kind: "close",
            actor: "lead",
            actorName: "Lead",
            body: "Charge ch_1 cleared",
            createdAt: "2026-11-05T11:30:00.000Z",
          },
        ],
        work: [
          {
            kind: "task",
            ref: "task-1",
            via: "explicit",
            linkedBy: "lead",
            linkedByName: "Lead",
            linkedAt: "2026-11-05T10:10:00.000Z",
            title: "Fix the retry",
            state: "done",
            owner: "native-coder",
            ownerName: "Coder 3",
            result: "Retry fixed",
          },
          {
            kind: "todo",
            ref: "todo-1",
            via: "inherited",
            linkedBy: "native-coder",
            linkedByName: "Coder 3",
            linkedAt: "2026-11-05T10:20:00.000Z",
            title: "Which card?",
            state: "queued",
            answer: "The test card",
          },
        ],
        timeline: [
          { at: "2026-11-05T10:00:00.000Z", kind: "opened", actor: "opener", actorName: "Acme Owner", text: "opened #7: Stripe" },
          { at: "2026-11-05T10:10:00.000Z", kind: "task", actor: "lead", actorName: "Lead", ref: "task-1", text: "created a task for Coder 3: Fix the retry" },
          { at: "2026-11-05T10:40:00.000Z", kind: "todo-answered", actor: "human:desktop", actorName: "Alex", ref: "todo-1", text: "answered: The test card" },
          { at: "2026-11-05T11:30:00.000Z", kind: "closed", actor: "lead", actorName: "Lead", ref: "e1", text: "closed with proof: Charge ch_1 cleared" },
        ],
      }}
    />,
  );
  for (const text of [
    "First paying team",
    "Cards charge once",
    "A live charge clears",
    "ship-check 2",
    "Charge ch_1 cleared",
    'aria-label="Work"',
    "Retry fixed",
    "Answer: The test card",
    "Coder 3 · done",
    "created a task for Coder 3: Fix the retry",
    "answered: The test card",
    ">Alex</span>",
    '<div class="md">Charge ch_1 cleared</div>',
  ])
    expect(html).toContain(text);
  expect(html).not.toContain("opened #7: Stripe");
  expect(html).not.toContain("closed with proof:");
  expect(html.indexOf("created a task")).toBeLessThan(html.indexOf("answered: The test"));
  expect(html.indexOf("answered: The test")).toBeLessThan(html.indexOf('<div class="md">Charge'));
});

it("#90-J a globe shows on the issue row whose owner holds an open page, and opens its live view", () => {
  const list = (owner: string) =>
    renderToStaticMarkup(
      <IssueListView
        list={{
          status: "ready",
          issues: [{ ...issue, owner }],
          open: 1,
          closed: 0,
        }}
        state="open"
        search=""
        onState={noop}
        onSearch={noop}
        onRefresh={noop}
        now={now}
      />,
    );
  browserFeed = { tabs: [{ seat: "native-coder", site: "stripe" }] };
  const withPage = list("native-coder");
  expect(withPage).toContain('href="/browser/native-coder/stripe"');
  expect(withPage).toContain('data-hint="Has a page open"');
  expect(withPage).toContain('href="/issues/7"');
  browserFeed = { tabs: [{ seat: "someone-else", site: "stripe" }] };
  expect(list("native-coder")).not.toContain("/browser/");
});
