import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { FirstTeamNextStep, firstTeamNeedsAccount } from "./FirstTeamNextStep";
import { workSnapshot } from "./work.test-fixtures";

const noAgents = { status: "ready", snapshot: { ...workSnapshot, agents: [] } } as const;
const withAgent = {
  status: "ready",
  snapshot: { ...workSnapshot, agents: [{} as never] },
} as const;
const idle = [{ enabled: true, status: "unavailable" }];
const ready = [{ enabled: true, status: "ready" }];

describe("firstTeamNeedsAccount", () => {
  it("shows the next step for a loaded team with no agent and no ready account", () => {
    expect(firstTeamNeedsAccount(noAgents as never, idle)).toBe(true);
    expect(firstTeamNeedsAccount(noAgents as never, [])).toBe(true);
  });

  it("keeps the composer once an account is ready or an agent exists", () => {
    expect(firstTeamNeedsAccount(noAgents as never, ready)).toBe(false);
    expect(firstTeamNeedsAccount(withAgent as never, idle)).toBe(false);
  });

  it("keeps the composer while the team or provider state is still loading", () => {
    expect(firstTeamNeedsAccount({ status: "loading" } as never, idle)).toBe(false);
    expect(firstTeamNeedsAccount(noAgents as never, null)).toBe(false);
    expect(firstTeamNeedsAccount(noAgents as never, undefined)).toBe(false);
  });
});

it("links the one next step to AI account settings", () => {
  const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
  const html = renderToStaticMarkup(
    <RouterContextProvider router={router}>
      <FirstTeamNextStep />
    </RouterContextProvider>,
  );
  expect(html).toContain("Connect an account to start your character");
  expect(html).toContain("Once your character starts, you can give it work here.");
  expect(html).toContain("Connect an account</a>");
  expect(html).toContain('href="/settings/ai-accounts"');
});
