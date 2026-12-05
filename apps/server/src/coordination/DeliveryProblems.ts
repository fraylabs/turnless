/** Existing delivery detectors own these facts; snapshots only copy their current read. */
export interface DeliveryProblem {
  /** What happened, for people: never a raw code, stack or ID. */
  readonly cause: string;
  /** Machine code behind `cause`, such as a readiness code or refusal reason. */
  readonly code?: string;
  /** Raw text behind `cause`, for a Details disclosure only. */
  readonly detail?: string;
  /** When the quota a held turn waits for resets (ISO); clients show it in local time. */
  readonly resetAt?: string;
  readonly fix: { readonly id: string; readonly label: string } | null;
  readonly instruction?: string;
  /** A normal wait stays in the status line without creating a stuck incident or alarm. */
  readonly informational?: boolean;
  readonly causeKey?: string;
  /** The exact turn whose lack of progress was detected. */
  readonly targetTurnId?: string;
  readonly incident?: { readonly id: string; readonly threadId: string; readonly since: string };
}

/** Identity and onset persist while a detector keeps reporting the same cause. */
export class DeliveryProblemMap extends Map<string, DeliveryProblem> {
  private readonly now: () => string;
  constructor(now: () => string) {
    super();
    this.now = now;
  }
  override set(key: string, problem: DeliveryProblem): this {
    const match = /^(held|hung|stuck|session|refused|readiness|undelivered|loop|schedule|spend):(.+)$/.exec(key);
    if (!match || problem.informational) return super.set(key, problem);
    const id = `delivery:${key}:${problem.causeKey ?? match[1]}`;
    const prior = this.get(key);
    const old = prior?.incident;
    return super.set(key, {
      ...problem,
      incident: {
        id,
        threadId: match[2]!,
        since:
          old?.id === id && prior?.targetTurnId === problem.targetTurnId ? old.since : this.now(),
      },
    });
  }
}
