import { describe, expect, it } from "vite-plus/test";
import { question, snapshot, target } from "./human.test-fixtures";
import {
  dockBadgeCount,
  feedAnchor,
  feedInboxItems,
  hasNativeWait,
  inboxCount,
  nativeAnchor,
} from "./Inbox.logic";
import type { HumanInboxItem } from "./ports";

const thread = (id: string, updatedAt: string, extra: object = {}) => ({
  environmentId: "local",
  id,
  projectId: "app",
  title: id,
  updatedAt,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  archivedAt: null as string | null,
  ...extra,
});
const approval: HumanInboxItem = {
  ...question,
  target: { ...target, id: "approval" },
  sourceId: "approval",
  kind: "approval",
  requestId: "r1",
  exactAction: "npm test",
  choices: [{ label: "Approve", decision: "accept" }],
};
const userOnlyTodo = {
  kind: "action" as const,
  recommendation: null,
  why: null,
  where: null,
  userOnly: true,
  blocked: false,
  unblocks: 0,
  fromDelegates: false,
};

describe("native waits", () => {
  it("recognizes thread-local approvals and questions for the sidebar", () => {
    expect(
      hasNativeWait(thread("approval", "2026-10-01T00:00:00Z", { hasPendingApprovals: true })),
    ).toBe(true);
    expect(hasNativeWait(thread("idle", "2026-10-01T00:00:00Z"))).toBe(false);
  });
  it("gives native and feed items distinct, scoped anchors", () => {
    expect(nativeAnchor("local", "a")).not.toBe(nativeAnchor("remote", "a"));
    expect(feedAnchor(target)).not.toBe(nativeAnchor(target.environmentId, target.id));
  });
});

describe("feed items", () => {
  it("shows every open question waiting on the user, user-only or not, once each", () => {
    const userOnly = { ...question, todo: userOnlyTodo };
    const duplicate = { ...userOnly, title: "Duplicate user request" };
    const plain = {
      ...question,
      target: { ...target, id: "plain" },
      sourceId: "plain",
      todo: { ...userOnlyTodo, userOnly: false },
    };
    const problem: HumanInboxItem = {
      ...question,
      target: { ...target, id: "problem" },
      kind: "problem",
      fix: null,
    };
    const notice: HumanInboxItem = {
      ...question,
      target: { ...target, id: "notice" },
      kind: "notice",
      actionRequired: true,
    };
    const items = feedInboxItems({
      ...snapshot,
      inbox: [userOnly, duplicate, plain, problem, notice, approval],
    });
    expect(items).toEqual([userOnly, plain]);
  });
});

describe("inboxCount", () => {
  it("is zero when the Turnless feed is not connected", () => {
    expect(
      inboxCount({
        feed: { status: "unavailable", reason: "Not connected" },
        feedConnected: false,
      }),
    ).toEqual({ count: 0, stale: false });
  });
  it("counts every question feed item, user-only or not", () => {
    expect(
      inboxCount({
        feed: {
          status: "ready",
          snapshot: {
            ...snapshot,
            inbox: [
              { ...question, todo: userOnlyTodo },
              { ...question, target: { ...target, id: "plain" }, sourceId: "plain" },
              approval,
            ],
          },
        },
        feedConnected: true,
      }),
    ).toEqual({ count: 2, stale: false });
  });
  it("keeps the last known feed items and marks the count out of date when a read fails", () => {
    expect(
      inboxCount({
        feed: { status: "unavailable", reason: "Offline", previous: snapshot },
        feedConnected: true,
      }),
    ).toEqual({ count: 1, stale: true });
    expect(inboxCount({ feed: { status: "loading" }, feedConnected: true })).toEqual({
      count: 0,
      stale: true,
    });
  });
  it("caps the Dock count and never shows a negative or fractional badge", () => {
    expect(dockBadgeCount(3)).toBe(3);
    expect(dockBadgeCount(5000)).toBe(1000);
    expect(dockBadgeCount(-1)).toBe(0);
    expect(dockBadgeCount(1.5)).toBe(0);
  });
});
