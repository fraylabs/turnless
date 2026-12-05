// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { openExistingBoardStore } from "@turnless/board-engine";
import { workflowGitHub } from "../pullRequest/WorkflowGitHub.ts";
import {
  observeWorkflowPulls,
  pendingWorkflowMerge,
  recordWorkflowReadFailure,
  settleWorkflowAction,
} from "../../../../turnless/modules/coordination/workflow-actions.mjs";
import {
  activeWorkflowIssues,
  workflowGate,
} from "../../../../turnless/modules/coordination/workflow-steps.mjs";

const READ_INTERVAL_MS = 60_000;

export function workflowHeartbeat() {
  const checked = new Map<string, number>();
  const inFlight = new Set<string>();
  return (database: string, now: number) => {
    if (inFlight.has(database) || now - (checked.get(database) ?? 0) < READ_INTERVAL_MS) return;
    checked.set(database, now);
    inFlight.add(database);
    const read = async () => {
      const store = openExistingBoardStore({ path: database, readOnly: true });
      let items;
      try {
        items = activeWorkflowIssues(store.db)
          .filter(({ state }) => workflowGate(state))
          .map((item) => ({
            ...item,
            pendingMerge: pendingWorkflowMerge(store, item),
          }));
      } finally {
        store.close();
      }
      for (const item of items) {
        const principal = { projectId: item.projectId, actor: item.state.workflow.github.actor };
        let observation;
        let mergeReceipt;
        try {
          const github = await workflowGitHub(item.state.workflow.github);
          if (item.pendingMerge)
            mergeReceipt = await github.merge(item.state, true, item.pendingMerge.at, now);
          else observation = await github.discover(item.state, now);
        } catch {
          // The Board records only the scoped repair, without the response or credentials.
        }
        const writable = openExistingBoardStore({ path: database, readOnly: false });
        try {
          if (mergeReceipt && item.pendingMerge) {
            settleWorkflowAction(
              writable,
              principal,
              item,
              "merge",
              item.pendingMerge,
              mergeReceipt,
            );
            continue;
          }
          if (observation) observeWorkflowPulls(writable, principal, item, observation);
          if ((!observation || !observation.readable) && !item.pendingMerge)
            recordWorkflowReadFailure(writable, principal, item);
        } catch {
          // A concurrent decision can invalidate this observation. Re-read on the next tick.
        } finally {
          writable.close();
        }
      }
    };
    void read()
      .catch(() => undefined)
      .finally(() => inFlight.delete(database));
  };
}
