// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Read-only issue views for the authenticated desktop/phone human boundary.
// They open the Board read-only, so a Board without issues yet reads as empty.
import { listIssues, readIssue } from "./issues.mjs";

const human = { actor: "human:desktop" };
const installed = (store) =>
  Boolean(
    store.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_issues'")
      .get(),
  );

export function humanIssueList(store, input = {}) {
  if (!installed(store)) return { issues: [], open: 0, closed: 0, outcomes: [] };
  return listIssues(store, human, {
    state: input.state ?? "open",
    ...(input.search?.trim() ? { search: input.search.trim() } : {}),
    limit: 200,
  });
}

export function humanIssueRead(store, issue) {
  if (!installed(store)) throw Error("Issue not found");
  return readIssue(store, human, issue);
}
