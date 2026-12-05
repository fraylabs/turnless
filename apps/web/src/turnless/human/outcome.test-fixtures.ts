import type { OutcomeSnapshot } from "./outcome-ports";
export const outcomeSnapshot: OutcomeSnapshot = {
  capturedAt: "2026-10-01T12:00:00Z",
  freshness: "current",
  projects: [{ environmentId: "test", projectId: "app", name: "Turnless" }],
  coverage: { from: "2026-09-30T00:00:00Z", to: "2026-10-02T00:00:00Z", complete: true },
  outcomes: [
    {
      environmentId: "test",
      projectId: "app",
      id: "finished",
      title: "Review human screens",
      result: "The reviewed screens keep unsupported actions unavailable.",
      owner: "Reviewer",
      completedAt: "2026-10-01T11:00:00Z",
      state: "done",
      evidence: [{ label: "Review", url: "https://example.test/review" }],
      verification: {
        by: "Builder",
        at: "2026-10-01T11:30:00Z",
        summary: "Confirmed against the source",
      },
    },
  ],
};
