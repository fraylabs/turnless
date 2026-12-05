import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { Outcomes, type OutcomesProps } from "./Outcomes";
import { outcomeSnapshot } from "./outcome.test-fixtures";
import type { OutcomeReadState } from "./outcome-ports";
// The needs-you count links to the Inbox; no routes are matched or loaded.
const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
const render = (read: OutcomeReadState, attention?: OutcomesProps["attention"]) =>
  renderToStaticMarkup(
    <RouterContextProvider router={router}>
      <Outcomes
        read={read}
        now={Date.parse(outcomeSnapshot.capturedAt)}
        timeZone="Asia/Singapore"
        onRefresh={() => {}}
        {...(attention ? { attention } : {})}
      />
    </RouterContextProvider>,
  );
it("shows result, evidence and recorded verifier without claiming a release", () => {
  const html = render({ status: "ready", snapshot: outcomeSnapshot });
  expect(html).toContain("1 finished today");
  expect(html).toContain(outcomeSnapshot.outcomes[0]!.result);
  expect(html).toContain("Checked by Builder");
  expect(html).toContain('rel="noopener noreferrer"');
  expect(html).not.toContain("does not mean it was released");
  expect(html).not.toContain("Verification not recorded");
});
it("distinguishes loading, unavailable, partial-empty and complete-empty history", () => {
  expect(render({ status: "loading" })).toContain("Loading outcomes");
  expect(
    render({ status: "unavailable", reason: "Outcomes are not connected yet." }),
  ).not.toContain("0 finished");
  const empty = { ...outcomeSnapshot, outcomes: [] };
  expect(render({ status: "ready", snapshot: empty })).toContain("Nothing finished yet");
  const partial = { ...empty, coverage: { ...empty.coverage, complete: false } };
  expect(render({ status: "ready", snapshot: partial })).toContain("Couldn’t load results");
  expect(render({ status: "ready", snapshot: partial })).toContain("Waiting for the latest update");
});
it("preserves failed/offline results with warnings and explicit missing verification", () => {
  const snapshot = {
    ...outcomeSnapshot,
    outcomes: [
      {
        ...outcomeSnapshot.outcomes[0]!,
        state: "failed" as const,
        verification: null,
        evidence: [],
      },
    ],
  };
  const html = render({ status: "unavailable", reason: "Disconnected", previous: snapshot });
  expect(html).toContain("Out of date");
  expect(html).not.toContain("Verification not recorded");
  expect(html).not.toContain("No evidence links recorded");
  expect(html).toContain("Failed");
  expect(html).toContain("1 failed");
});

it("shows shared attention counts without inventing zero for unknown values", () => {
  const known = render(
    { status: "ready", snapshot: outcomeSnapshot },
    { stuck: 2, needsYou: 3, stale: false },
  );
  expect(known).toContain("2 stuck");
  expect(known).toContain("3 need you");
  expect(
    render({ status: "ready", snapshot: outcomeSnapshot }, { stuck: 0, needsYou: 1, stale: false }),
  ).toContain("1 needs you");
  const unknown = render(
    { status: "ready", snapshot: outcomeSnapshot },
    { stuck: null, needsYou: null, stale: true },
  );
  expect(unknown).not.toContain("stuck");
  expect(unknown).not.toContain("0 need you");
});
it("labels finished rows by the local day and authorized project", () => {
  const html = render({ status: "ready", snapshot: outcomeSnapshot });
  expect(html).toContain('aria-label="Outcomes on 2026-10-01"');
  expect(html).toContain("<h4");
});

it("shows who answered for you", () => {
  const answerSummary = "Operator 2 answered for you: Use the existing adapter";
  expect(
    render({
      status: "ready",
      snapshot: {
        ...outcomeSnapshot,
        outcomes: outcomeSnapshot.outcomes.map((entry) => ({ ...entry, answerSummary })),
      },
    }),
  ).toContain(answerSummary);
});
