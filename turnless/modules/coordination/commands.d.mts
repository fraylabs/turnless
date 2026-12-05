// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { TurnlessHandoff } from "@t3tools/contracts";
import type { BoardStore } from "@turnless/board-engine";

type ItemMethod = { readonly name: string; readonly version: string };

export type TurnlessCommand =
  | { command: "workflow.list" }
  | { command: "workflow.read"; name: string; version?: number | undefined }
  | { command: "workflow.propose"; key: string; name: string; change: object; reason: string }
  | {
      command: "issue.draft";
      key: string;
      workflow: object;
      owner: string;
      title: string;
      body: string;
      repository: object;
      headRepository?: object | undefined;
      headRef: string;
      wanted?: string | undefined;
      doneMeans?: string | undefined;
    }
  | { command: "issue.readDraft"; draft: string }
  | { command: "issue.dropDraft"; draft: string; version: number }
  | {
      command: "issue.editDraft";
      key: string;
      draft: string;
      version: number;
      title?: string | undefined;
      body?: string | undefined;
      wanted?: string | null | undefined;
      doneMeans?: string | null | undefined;
      repository?: object | undefined;
      headRepository?: object | undefined;
      headRef?: string | undefined;
    }
  | { command: "step.source"; key: string; issue: number | string; url: string }
  | { command: "step.handIn"; key: string; issue: number | string; proof: string | object }
  | { command: "inbox" }
  | {
      command: "meeting.start";
      key?: string;
      title: string;
      members: readonly string[];
      body?: string;
    }
  | { command: "meeting.say"; key?: string; meeting: string; body: string; replyTo?: string }
  | { command: "meeting.read"; meeting: string }
  | { command: "meeting.close"; meeting: string }
  | {
      command: "issue.open";
      key: string;
      title: string;
      body: string;
      owner?: string;
      wanted?: string;
      doneMeans?: string;
      outcome?: number | string;
      method?: ItemMethod;
    }
  | {
      command: "issue.update";
      key: string;
      issue: number | string;
      title?: string;
      wanted?: string | null;
      doneMeans?: string | null;
      outcome?: number | string | null;
      method?: ItemMethod | null;
    }
  | { command: "outcome.create"; key: string; title: string; measure: string; owner?: string }
  | {
      command: "outcome.update";
      key: string;
      outcome: number | string;
      title?: string;
      measure?: string;
      owner?: string;
      state?: "active" | "achieved" | "dropped";
    }
  | { command: "outcome.list"; state?: "active" | "achieved" | "dropped" | "all" }
  | { command: "outcome.get"; outcome: number | string }
  | {
      command: "issue.comment";
      key: string;
      issue: number | string;
      body: string;
      /** When the issue owner is asking the opener a question. */
      askOpener?: boolean;
      needsAnswerNow?: boolean;
    }
  | {
      command: "issue.assign";
      key: string;
      issue: number | string;
      owner?: string;
      rank?: number | null;
    }
  | {
      command: "issue.close";
      key: string;
      issue: number | string;
      body: string;
      duplicateOf?: number | string;
    }
  | { command: "issue.reopen"; key: string; issue: number | string; body: string }
  | {
      command: "issue.list";
      state?: "open" | "closed" | "all";
      search?: string;
      owner?: string;
      limit?: number;
      outcome?: number | string;
    }
  | { command: "issue.read"; issue: number | string }
  | { command: "roster.list"; includeArchived?: boolean }
  | {
      command: "roster.put";
      key: string;
      id: string;
      expectedVersion: number;
      role: string | null;
      reportsTo: string | null;
      lifecycle: "active" | "archived";
      aliases: readonly string[];
      seat?: { title?: string; outcome?: string };
    }
  | { command: "task.reassign"; key: string; id: string; expectedVersion: number; owner: string }
  | { command: "task.cancel"; key: string; id: string; expectedVersion: number; reason: string }
  | { command: "schedule.list"; includeFinished?: boolean }
  | { command: "schedule.get"; id: string }
  | {
      command: "schedule.create";
      key: string;
      id: string;
      owner: string;
      title: string;
      body: string;
      timezone: string;
      cron?: string;
      at?: string;
    }
  | {
      command: "schedule.update";
      key: string;
      id: string;
      expectedVersion: number;
      state?: "active" | "paused" | "cancelled";
      owner?: string;
      title?: string;
      body?: string;
      timezone?: string;
      cron?: string | null;
      at?: string | null;
    }
  | {
      command: "message";
      id?: string;
      key?: string;
      to?: string | ReadonlyArray<string>;
      title?: string;
      body: string;
      parentId?: string;
      urgency?: "now" | "normal" | "fyi";
      notify?: boolean;
    }
  | { command: "digest"; since?: string; limit?: number }
  | {
      command: "announce";
      key: string;
      title?: string;
      body: string;
      includeWorkers?: boolean;
      urgent?: boolean;
    }
  | {
      command: "decision.record";
      key: string;
      text: string;
      decidedBy?: "user" | "self";
      scope?: string;
      source?: string;
      replaces?: string;
      decidedAt?: string;
      rule?: boolean;
      heading?: string;
      /** Rules only, handled by the server: a one-line summary, or false to record quietly. */
      announce?: boolean | string;
    }
  | {
      command: "decision.list";
      query?: string;
      scope?: string;
      since?: string;
      includeSuperseded?: boolean;
      limit?: number;
    }
  | {
      command: "integration.put";
      id: string;
      service: string;
      name: string;
      identity?: string;
      account?: string;
      purpose?: string;
      health: "working" | "expiring" | "failing";
      expiresAt?: string;
      lastUsedAt?: string;
      cost?: string;
    }
  | { command: "integration.list" }
  | { command: "history.search"; query?: string; since?: string; until?: string; limit?: number }
  | { command: "read" | "task.get"; id: string }
  | { command: "list"; before?: number; limit?: number; search?: string }
  | {
      command: "task.assign";
      key: string;
      id: string;
      title: string;
      body: string;
      owner: string;
      summary: string;
      parentId?: string;
      issue?: number | string;
    }
  | {
      command: "task.dispose";
      key?: string;
      id: string;
      expectedVersion?: number;
      outcome?: "done" | "working" | "waiting";
      waitingOn?:
        | { person: string; question?: string }
        | { job: string }
        | { tasks: string | readonly string[] }
        | { outside: string };
      then?: string;
      disposition?: "done" | "continuing" | "waiting";
      summary?: string;
      result?: string;
      nextAction?: string;
      progressCommits?: readonly string[];
      question?: string;
      answerer?: string;
      waitForChildren?: boolean;
      waitForJob?: string;
      waitForMessageFrom?: string;
      waitForReplyTo?: string;
      waitForTask?: string;
      waitForTasks?: readonly string[];
      waitOutside?: string;
      escalation?: { missing: string; attempted: string; whyHuman: string };
      kind?: "decision" | "action";
      recommendation?: string;
      why?: string;
      where?: string;
      userOnly?: boolean;
    }
  | {
      command: "todo.create";
      handoff?: TurnlessHandoff;
      key: string;
      id: string;
      title: string;
      ask: string;
      kind?: "decision" | "action";
      recommendation?: string;
      why?: string;
      where?: string;
      userOnly?: boolean;
      issue?: number | string;
    }
  | {
      command: "task.answer";
      key: string;
      id: string;
      expectedVersion: number;
      questionId: string;
      answer: string;
    };

export function executeCommand(
  store: BoardStore,
  principal: {
    actor: string;
    projectId: string;
    memberIds: readonly string[];
    nativeThreadId?: string;
    recoverySeat?: string;
    companyRoot?: string;
    inboxDelegates?: readonly string[];
    attachedProjectIds?: ReadonlySet<string>;
    rosterThreads?: readonly import("./roster.mjs").RosterThread[];
    rosterAdministrators?: readonly string[] | ReadonlySet<string>;
    /** Current native members verified against installed legacy registrations. */
    memberBindings?: readonly { readonly actor: string; readonly nativeThreadId: string }[];
    meetingLink?: { readonly alias: string; readonly actor: string; readonly title: string };
  },
  input: TurnlessCommand,
): unknown;
export function validateCommand(input: unknown): void;
