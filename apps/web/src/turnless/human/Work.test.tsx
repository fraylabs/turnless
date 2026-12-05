import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { Work, WhatsHappening } from "./Work";
import { workSnapshot } from "./work.test-fixtures";
import type { WorkReadState } from "./work-ports";

vi.mock("./CompanyScope", () => ({ useCompanyScope: () => null }));
// Chat links need a router context; no routes are matched or loaded.
const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
const render = (read: WorkReadState, now = Date.parse(workSnapshot.capturedAt)) =>
  renderToStaticMarkup(
    <RouterContextProvider router={router}>
      <Work read={read} now={now} onRefresh={() => {}} />
    </RouterContextProvider>,
  );
it("shows one cross-project board and explicit waiting/failed dependency chips", () => {
  const html = render({ status: "ready", snapshot: workSnapshot });
  for (const label of [
    "All projects",
    "All agents",
    "Queued",
    "In progress",
    "Waiting",
    "Done",
    "Waiting on Reviewer: Review the site",
    "Waiting on Builder: Build the package",
    "Test site",
  ])
    expect(html).toContain(label);
  expect(html).toContain("What’s happening");
  expect(html).toContain("line-clamp-2 break-words");
  expect(html).toContain("Next");
  expect(html).not.toContain("Priority");
  expect(html).not.toMatch(/Needs\s+you/);
});
it("names the first open child and counts the others instead of saying follow-up tasks", () => {
  const task = workSnapshot.tasks[0]!;
  const html = render({
    status: "ready",
    snapshot: {
      ...workSnapshot,
      tasks: [
        {
          ...task,
          state: "waiting",
          waitingOn: "its follow-up tasks",
          dependencies: [
            {
              kind: "task",
              scope: task.owner,
              title: "Cloudflare role",
              ownerName: "Infrastructure",
              state: "unfinished",
            },
            {
              kind: "task",
              scope: task.owner,
              title: "Apple account",
              ownerName: "Infrastructure",
              state: "unfinished",
            },
            {
              kind: "task",
              scope: task.owner,
              title: "Enable billing",
              ownerName: "ActAs Owner",
              state: "unfinished",
            },
          ],
        },
      ],
      queues: [],
    },
  });
  expect(html).toContain("Waiting on Infrastructure: Cloudflare role and 2 more");
  expect(html).not.toContain("Waiting on its follow-up tasks");
});
it("separates unavailable and empty work without displaying fixture data", () => {
  expect(render({ status: "unavailable", reason: "Not connected" })).not.toContain(
    "Build the screens",
  );
  expect(render({ status: "unavailable", reason: "Not connected" })).not.toContain("No tasks yet");
  expect(
    render({ status: "ready", snapshot: { ...workSnapshot, tasks: [], queues: [] } }),
  ).toContain("No tasks yet");
});
it("keeps stale cards, says they're out of date and offers no reordering", () => {
  const html = render({ status: "unavailable", reason: "Connection lost", previous: workSnapshot });
  expect(html).toContain("Work is out of date");
  expect(html).toContain("Build the screens");
  expect(html).not.toContain("Move ");
});

it("keeps answer details collapsed until the task card is opened", () => {
  const answerSummary = "Operator 2 answered for you: Use the existing adapter";
  const html = render({
    status: "ready",
    snapshot: {
      ...workSnapshot,
      tasks: workSnapshot.tasks.map((entry) => ({ ...entry, answerSummary })),
    },
  });
  expect(html).toContain(workSnapshot.tasks[0]!.title);
  const collapsed = /<summary[^>]*>([\s\S]*?)<\/summary>/.exec(html)?.[1] ?? "";
  expect(collapsed).not.toContain(answerSummary);
  expect(html).toContain(answerSummary);
});

it("shows the one-line summary first and wait age on waiting cards", () => {
  const now = Date.parse("2026-10-03T01:00:00Z");
  const html = render(
    {
      status: "ready",
      snapshot: {
        ...workSnapshot,
        tasks: [
          {
            ...workSnapshot.tasks[0]!,
            state: "waiting",
            waitingOn: "Reviewer",
            updatedAt: "2026-10-01T01:00:00Z",
            waitReason: "The review is still pending.",
          },
        ],
        queues: [],
      },
    },
    now,
  );
  const collapsed = /<summary[^>]*>([\s\S]*?)<\/summary>/.exec(html)?.[1] ?? "";
  expect(collapsed).toContain("Build the first release screen.");
  expect(collapsed).not.toContain("Build the screens");
  expect(html).toContain("Waiting on Reviewer since Thu 9:00 AM · needs a check");
  expect(html).toContain("whitespace-normal break-words text-xs text-amber-700");
  expect(html).toContain("The review is still pending.");
});

it("puts a recent wait age after a dot instead of 'since'", () => {
  const now = Date.parse("2026-10-03T01:00:00Z");
  const html = render(
    {
      status: "ready",
      snapshot: {
        ...workSnapshot,
        tasks: [
          {
            ...workSnapshot.tasks[0]!,
            state: "waiting",
            waitingOn: "Copy Writer",
            updatedAt: "2026-10-03T00:55:00Z",
          },
        ],
        queues: [],
      },
    },
    now,
  );
  expect(html).toContain("Waiting on Copy Writer · 5m ago");
  expect(html).not.toContain("since 5m ago");
});

it("shows one plain latest-summary line per product", () => {
  const html = renderToStaticMarkup(<WhatsHappening projects={workSnapshot.projects} />);
  expect(html.match(/<p\b/g)).toHaveLength(workSnapshot.projects.length);
  expect(html).toContain("Test app is ready for review.");
  expect(html).toContain("Test site is ready for review.");
  expect(html).not.toContain("Build the screens");
});
