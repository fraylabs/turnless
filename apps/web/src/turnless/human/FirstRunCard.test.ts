import { describe, expect, it } from "vite-plus/test";
import { FIRST_OWNER_ID, firstRun, type FirstRunMemory } from "./FirstRunCard";
import { agent, question, snapshot, target } from "./human.test-fixtures";
import type { HumanSnapshot } from "./ports";

const now = Date.parse("2026-10-08T10:00:00Z");
const minuteAgo = "2026-10-08T09:59:00Z";
const owner: HumanSnapshot["agents"][number] = {
  ...agent,
  id: FIRST_OWNER_ID,
  execution: "running",
};
const fresh: FirstRunMemory = {
  seen: false,
  doneDismissedAt: null,
  snagDismissedKey: null,
  idleSince: null,
};
type First = NonNullable<HumanSnapshot["firstRun"]>;
const team = (
  extra: Partial<typeof owner> = {},
  inbox: HumanSnapshot["inbox"] = [],
  first: First = { welcome: "in-progress", createdAt: minuteAgo, pick: null },
): HumanSnapshot => ({ ...snapshot, agents: [{ ...owner, ...extra }], inbox, firstRun: first });
// The inbox item's ID is the question's; the task ID is what names the first To-do.
const todo = { ...question, taskId: "turnless-first-next" } as HumanSnapshot["inbox"][number];
const wait = { reason: "Who is this for?", inboxTarget: { ...target, id: "q" } };
const pick = (
  state: "to-do" | "in-progress" | "done",
  completedAt: string | null = null,
): First => ({
  welcome: "done",
  createdAt: minuteAgo,
  pick: { state, title: "Write a README", result: "Wrote README.md.", completedAt },
});
const stopped40s = { ...fresh, idleSince: now - 40_000 };

describe("the first-run slot", () => {
  it("sets up until the first To-do exists, then gives the To-do the room", () => {
    expect(firstRun(team(), now, fresh).phase).toBe("setting-up");
    const other = { ...question, target: { ...target, id: "turnless-first-next" } };
    expect(firstRun(team({}, [other]), now, fresh).phase).toBe("setting-up");
    expect(firstRun(team({}, [todo]), now, fresh).phase).toBe("hidden");
  });

  it("counts from the team's creation, not from when the app was first opened", () => {
    // The app may have been open for days (signing in first); the team is a minute old.
    expect(firstRun(team(), now, fresh).phase).toBe("setting-up");
    const old = team({}, [], {
      welcome: "in-progress",
      createdAt: "2026-10-08T09:45:00Z",
      pick: null,
    });
    expect(firstRun(old, now, fresh).phase).toBe("snag");
  });

  it("says the lead hit a snag when it stops running, and lets the person dismiss it", () => {
    const quiet = team({ execution: "unknown" });
    expect(firstRun(quiet, now, { ...fresh, idleSince: now - 10_000 }).phase).toBe("setting-up");
    expect(firstRun(quiet, now, stopped40s).phase).toBe("snag");
    expect(firstRun(quiet, now, { ...stopped40s, snagDismissedKey: "stopped" }).phase).toBe(
      "hidden",
    );
    const blocked = team({}, [], { welcome: "waiting", createdAt: minuteAgo, pick: null });
    expect(firstRun(blocked, now, fresh).phase).toBe("snag");
  });

  it("stays out of the way while the lead is asking the person something", () => {
    // A welcome waiting on its own question to the person isn't a snag.
    const asking = team({ humanWait: wait }, [], {
      welcome: "waiting",
      createdAt: minuteAgo,
      pick: null,
    });
    expect(firstRun(asking, now, fresh).phase).toBe("hidden");
    // A follow-up To-do during the pick: the To-do says what's happening.
    const followUp = team({ humanWait: wait }, [], pick("in-progress"));
    expect(firstRun(followUp, now, fresh).phase).toBe("hidden");
  });

  it("keeps the slot while the lead does the pick, and calls a stopped pick a snag", () => {
    expect(firstRun(team({}, [], pick("in-progress")), now, fresh)).toMatchObject({
      phase: "working",
      title: "Write a README",
    });
    const idle = team({ execution: "idle" }, [], pick("in-progress"));
    expect(firstRun(idle, now, stopped40s).phase).toBe("snag");
  });

  it("says Done, until that pick's Done is let go or it is old", () => {
    const done = team({}, [], pick("done", minuteAgo));
    expect(firstRun(done, now, fresh)).toMatchObject({ phase: "done", result: "Wrote README.md." });
    expect(firstRun(done, now, { ...fresh, doneDismissedAt: minuteAgo }).phase).toBe("hidden");
    // Letting go of another pick's Done doesn't hide this one.
    const other = { ...fresh, doneDismissedAt: "2026-10-07T09:00:00Z" };
    expect(firstRun(done, now, other).phase).toBe("done");
    const old = team({}, [], pick("done", "2026-10-08T07:00:00Z"));
    expect(firstRun(old, now, fresh).phase).toBe("hidden");
  });

  it("goes away when the lead finishes other work without the first To-do", () => {
    const elsewhere = team(
      { lastResult: { title: "Fix the logo", result: null, at: minuteAgo } },
      [],
      { welcome: "done", createdAt: minuteAgo, pick: null },
    );
    expect(firstRun(elsewhere, now, fresh).phase).toBe("hidden");
    expect(firstRun(team(), now, { ...fresh, seen: true }).phase).toBe("hidden");
  });
  it("shows a confirmed incident as the snag, and brings back a dismissed one when a new incident appears", () => {
    const signedOut = {
      reason: "Codex is signed out.",
      fix: null,
      instruction: "Sign in to Codex again in Settings › Accounts.",
      incidentId: "delivery:session:a:signed-out",
    };
    const stuck = team({ problem: signedOut });
    expect(firstRun(stuck, now, fresh)).toMatchObject({
      phase: "snag",
      key: "incident:delivery:session:a:signed-out",
    });
    const dismissed = { ...fresh, snagDismissedKey: "incident:delivery:session:a:signed-out" };
    expect(firstRun(stuck, now, dismissed).phase).toBe("hidden");
    const quota = team({ problem: { ...signedOut, incidentId: "delivery:held:a:quota" } });
    expect(firstRun(quota, now, dismissed).phase).toBe("snag");
    // Also during the pick.
    const picking = team({ problem: signedOut }, [], pick("in-progress"));
    expect(firstRun(picking, now, fresh).phase).toBe("snag");
  });
});
