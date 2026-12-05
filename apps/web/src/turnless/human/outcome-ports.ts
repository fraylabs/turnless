import type { HumanScope } from "./ports";

/** Adapter-local boundary; completion never implies a release or an installation. */
export interface HumanOutcome extends HumanScope {
  readonly id: string;
  readonly title: string;
  /** Null when the agent recorded no result. */
  readonly result: string | null;
  readonly answerSummary?: string;
  readonly owner: string;
  readonly ownerThreadId?: string;
  readonly completedAt: string;
  readonly state: "done" | "failed" | "cancelled";
  readonly evidence: ReadonlyArray<{ readonly label: string; readonly url: string }>;
  readonly verification: {
    readonly by: string;
    readonly at: string;
    readonly summary: string;
  } | null;
}
export interface OutcomeSnapshot {
  readonly capturedAt: string;
  readonly freshness: "current" | "stale";
  /** Complete authorized project coverage, supplied by the engine. */
  readonly projects: ReadonlyArray<HumanScope & { readonly name: string }>;
  /** Inclusive from / exclusive to. Partial history cannot imply an empty day. */
  readonly coverage: { readonly from: string; readonly to: string; readonly complete: boolean };
  readonly outcomes: ReadonlyArray<HumanOutcome>;
}
export type OutcomeReadState =
  | { readonly status: "loading" }
  | { readonly status: "unavailable"; readonly reason: string; readonly previous?: OutcomeSnapshot }
  | { readonly status: "ready"; readonly snapshot: OutcomeSnapshot };
export interface OutcomePorts {
  read(signal: AbortSignal): Promise<OutcomeSnapshot>;
  subscribe(onChanged: () => void): () => void;
}
export const unavailableOutcomePorts: OutcomePorts = {
  async read() {
    throw new Error("Outcomes are not connected yet.");
  },
  subscribe() {
    return () => {};
  },
};
