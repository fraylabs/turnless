import type { TurnlessHandoff, TurnlessWorkflowApprovalPreview } from "@t3tools/contracts";
import type { ProviderApprovalDecision, ProviderUserInputAnswers } from "@t3tools/contracts";

/** Adapter-local v0. The engine owns authorization, freshness and mutation receipts. */
export interface HumanScope {
  readonly environmentId: string;
  readonly projectId: string;
}
export interface HumanTarget extends HumanScope {
  readonly id: string;
  readonly revision: string;
  readonly fingerprint: string;
}
export interface HumanTaskRef extends HumanScope {
  readonly id: string;
  readonly title: string;
  readonly projectName: string;
  readonly state: "to-do" | "in-progress" | "waiting" | "done" | "failed" | "cancelled";
  readonly waitingOn?: string;
}
export interface SafeFix {
  readonly target: HumanTarget;
  /** Opaque server-issued action, never a script or a guessed recovery command. */
  readonly actionId: string;
  readonly label: string;
}
export interface HumanAgent extends HumanScope {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly secretGrants?: ReadonlyArray<string>;
  readonly tools?: ReadonlyArray<string>;
  readonly reportsTo?: string | null;
  readonly lifecycle: "active" | "off";
  readonly execution: "running" | "idle" | "unknown";
  readonly current: HumanTaskRef | null;
  readonly next: HumanTaskRef | null;
  readonly queuedCount: number;
  readonly lastActiveAt: string | null;
  /** The soonest active scheduled run; absent when none is scheduled. */
  readonly nextRun?: { readonly title: string; readonly at: string };
  readonly startedAt: string | null;
  readonly humanWait: {
    readonly reason: string;
    readonly inboxTarget: HumanScope & { readonly id: string };
  } | null;
  readonly waitReason: string | null;
  /** A confirmed engine failure, not an elapsed-time heuristic in the UI. */
  readonly problem: {
    /** A plain sentence; the recorded code and text behind it are `raw`. */
    readonly reason: string;
    readonly raw?: string;
    readonly fix: SafeFix | null;
    readonly instruction?: string;
    /** The incident this is; a new one is a new problem. */
    readonly incidentId?: string;
  } | null;
  /** Character look chosen at hire; older agents get one from the app. */
  readonly look?: { readonly family: number; readonly shape: number };
  /** The most recent finished task, for an idle agent's line. */
  readonly lastResult?: {
    readonly title: string;
    readonly result: string | null;
    readonly at: string;
  } | null;
  /** The roster list group; absent when ungrouped. */
  readonly group?: string;
  /** A one-shot ephemeral hire; never shown in the seat list. */
  readonly ephemeral?: true;
  /** Unfinished tasks the agent owns, in any state. */
  readonly openTasks?: number;
  /** When its latest turn last moved; null when it never ran one. */
  readonly lastTurnAt?: string | null;
  /** One-shot sub-agents running inside its conversation right now. */
  readonly runningAgents?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}
export interface HumanTodo {
  readonly handoff?: TurnlessHandoff;
  readonly kind: "decision" | "action";
  readonly recommendation: string | null;
  readonly why: string | null;
  readonly where: string | null;
  readonly userOnly: boolean;
  readonly step?: number;
  readonly choices?: ReadonlyArray<string>;
  readonly blocked: boolean;
  readonly unblocks: number;
  readonly fromDelegates: boolean;
}
interface InboxBase {
  readonly target: HumanTarget;
  /** Underlying scoped question, approval or incident identity, used for deduplication. */
  readonly sourceId: string;
  readonly title: string;
  readonly context: string;
  readonly answerSummary?: string;
  readonly askedBy: string;
  readonly projectName: string;
  /** Company label when Work spans linked Boards. */
  readonly side?: string;
  readonly threadId: string | null;
  readonly createdAt: string;
  readonly state: "open" | "resolved" | "withdrawn";
  readonly blocks: HumanTaskRef | null;
}
export type HumanInboxItem = InboxBase &
  (
    | {
        readonly kind: "question";
        readonly questionId: string;
        /** The Board task the question belongs to. */
        readonly taskId?: string;
        readonly choices: ReadonlyArray<{
          readonly label: string;
          readonly answer: string;
          readonly recommended?: boolean;
          /** Not an answer: moves focus to the reply field. */
          readonly focusReply?: boolean;
        }>;
        readonly allowReply: boolean;
        /** The user's To-do details, when the asking agent gave them. */
        readonly todo?: HumanTodo;
        readonly approvalPreview?: TurnlessWorkflowApprovalPreview;
      }
    | {
        readonly kind: "approval";
        readonly requestId: string;
        readonly exactAction: string;
        readonly choices: ReadonlyArray<{
          readonly label: string;
          readonly decision: ProviderApprovalDecision;
        }>;
      }
    | {
        readonly kind: "plan-question";
        readonly requestId: string;
        readonly questions: ReadonlyArray<{ readonly id: string; readonly text: string }>;
      }
    | {
        readonly kind: "problem";
        readonly fix: SafeFix | null;
        readonly instruction?: string;
        /** The recorded code and text behind `context`, for Details. */
        readonly raw?: string;
      }
    | { readonly kind: "notice"; readonly actionRequired: boolean }
  );
export interface HumanSnapshot {
  readonly capturedAt: string;
  readonly freshness: "current" | "stale";
  /** Complete authorized coverage; never populated from chats or local inventory. */
  readonly projects: ReadonlyArray<HumanScope & { readonly name: string }>;
  readonly agents: ReadonlyArray<HumanAgent>;
  readonly inbox: ReadonlyArray<HumanInboxItem>;
  readonly health: {
    readonly summary: string;
    readonly problem: boolean;
    readonly fix: SafeFix | null;
  };
  /** The first-run tasks (FirstRun.ts), when this team has them. */
  readonly firstRun?: {
    readonly welcome: HumanTaskRef["state"] | null;
    /** When the team was created (the welcome task was assigned). */
    readonly createdAt: string | null;
    readonly pick: {
      readonly state: HumanTaskRef["state"];
      readonly title: string;
      readonly result: string | null;
      readonly completedAt: string | null;
    } | null;
  };
}
export type HumanReadState =
  | { readonly status: "loading" }
  | { readonly status: "unavailable"; readonly reason: string; readonly previous?: HumanSnapshot }
  | { readonly status: "ready"; readonly snapshot: HumanSnapshot };
export type HumanMutation =
  | {
      readonly kind: "reorder-queue";
      readonly target: HumanTarget;
      readonly orderedTasks: ReadonlyArray<HumanTarget>;
    }
  | {
      readonly kind: "answer-question";
      readonly target: HumanTarget;
      readonly questionId: string;
      readonly answer: string;
    }
  | {
      readonly kind: "answer-approval";
      readonly target: HumanTarget;
      readonly threadId: string;
      readonly requestId: string;
      readonly decision: ProviderApprovalDecision;
    }
  | {
      readonly kind: "answer-plan-question";
      readonly target: HumanTarget;
      readonly threadId: string;
      readonly requestId: string;
      readonly answers: ProviderUserInputAnswers;
    }
  | { readonly kind: "fix"; readonly target: HumanTarget; readonly actionId: string };
export interface HumanMutationReceipt {
  readonly mutationId: string;
  readonly status: "resolved" | "accepted" | "unknown" | "rejected";
  readonly explanation: string;
}
export interface HumanPorts {
  read(signal: AbortSignal): Promise<HumanSnapshot>;
  subscribe(onChanged: () => void): () => void;
  /** Same mutation ID and exact payload are retained until receipt reconciliation. */
  mutate(mutationId: string, input: HumanMutation): Promise<HumanMutationReceipt>;
  receipt(mutationId: string, signal: AbortSignal): Promise<HumanMutationReceipt>;
}
/** Production fallback. Synthetic data must be imported only by tests/dev previews. */
export const unavailableHumanPorts: HumanPorts = {
  async read() {
    throw new Error("Team and Inbox are not connected yet.");
  },
  subscribe() {
    return () => {};
  },
  async mutate() {
    throw new Error("This action is not available yet.");
  },
  async receipt() {
    throw new Error("Couldn’t check whether this action finished.");
  },
};
