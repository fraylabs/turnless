// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { TurnlessWorkflowApprovalPreview } from "@t3tools/contracts";
import type { BoardStore } from "@turnless/board-engine";
import {
  draftFor,
  workflowQuestion,
} from "../../../../turnless/modules/coordination/workflow-drafts.mjs";
import {
  workflowGate,
  workflowState,
} from "../../../../turnless/modules/coordination/workflow-steps.mjs";
import { maskSecrets } from "./maskSecrets.ts";

type ApprovalCard = {
  title: string;
  text: string;
  preview?: TurnlessWorkflowApprovalPreview;
};

function displayText(text: string): string {
  return text.replace(/<!--\s*turnless-(?:publication|pr):[^]*?-->/g, "").trim();
}

/** Read the approval's original data, including cards written by older versions. */
export function workflowApprovalCard(
  store: BoardStore,
  taskId: string,
  text: string,
): ApprovalCard | undefined {
  const question = workflowQuestion(store.db, taskId);
  if (!question || question.kind === "definition") return;
  if (question.kind === "draft") {
    const { version, payload } = draftFor(store, question.id);
    if (version !== question.version) return;
    const destination = `Publish to ${payload.repository.slug} (repository ${payload.repository.id})`;
    return {
      title: `${payload.title} — Ok this issue?`,
      text: displayText(question.privateContext),
      preview: {
        markdown: `${destination}\n\n${displayText(payload.publicBody)}`,
        copyText: question.privateContext,
      },
    };
  }
  const state = workflowState(store.db, question.issue);
  if (!state) return;
  const issue = store.db
    .prepare<{ title: string }>("SELECT title FROM turnless_issues WHERE number=?")
    .get(question.issue);
  if (!issue) return;
  const gate = workflowGate({ workflow: state.workflow, index: question.index });
  const title = issue.title;
  if (gate === "send") return { title: `${title} — Send to the tech lead`, text };
  if (gate === "lead" && question.source) {
    return {
      title: `${title} — Tech lead said yes?`,
      text,
      preview: {
        copyText: text,
        link: { href: maskSecrets(question.source), label: "View the tech lead’s response" },
      },
    };
  }
  const repository = state.repository.slug;
  const source =
    state.headRepository.slug === repository
      ? state.headRef
      : `${state.headRepository.slug}:${state.headRef}`;
  const location = `${repository} · ${source}`;
  if (gate === "open" && question.candidate) {
    const { head, title: pullTitle, body } = question.candidate;
    const fork =
      state.headRepository.slug === repository ? "" : `${state.headRepository.slug.split("/")[0]}:`;
    return {
      title: `${title} — Ok this PR?`,
      text: `${location}\nRevision ${head.slice(0, 7)}\n\n${pullTitle}\n\n${displayText(body)}`,
      preview: {
        copyText: text,
        link: {
          href: `https://github.com/${repository}/compare/${fork}${head}`,
          label: "View changes",
        },
      },
    };
  }
  if (gate === "merge" && question.pr && question.head) {
    return {
      title: `${title} — Merge?`,
      text: `${location}\n${text.replace(question.head, question.head.slice(0, 7))}`,
      preview: {
        copyText: text,
        link: {
          href: `https://github.com/${repository}/pull/${question.pr}/files`,
          label: "View changes",
        },
      },
    };
  }
}
