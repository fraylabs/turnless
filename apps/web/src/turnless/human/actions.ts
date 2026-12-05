import type { HumanMutation, HumanMutationReceipt } from "./ports";

export interface HumanActionRecord {
  readonly key: string;
  readonly mutationId: string;
  readonly input: HumanMutation;
  readonly receipt: HumanMutationReceipt;
  /** Authoritative snapshot that offered this attempt; survives card remounts/reloads. */
  readonly offeredAt?: string;
}
/** Bind this store to the authenticated viewer; failure must stop new submissions. */
export interface HumanActionStore {
  read(): ReadonlyArray<HumanActionRecord>;
  write(records: ReadonlyArray<HumanActionRecord>): void;
}
export interface HumanActionTransport {
  mutate(mutationId: string, input: HumanMutation): Promise<HumanMutationReceipt>;
  receipt(mutationId: string, signal: AbortSignal): Promise<HumanMutationReceipt>;
}
const actionEntityKey = (input: HumanMutation): string =>
  JSON.stringify([input.target.environmentId, input.target.projectId, input.target.id, input.kind]);
const actionKey = (input: HumanMutation): string =>
  JSON.stringify([
    actionEntityKey(input),
    input.target.revision,
    input.target.fingerprint,
    input.kind === "reorder-queue"
      ? input.target.id
      : input.kind === "fix"
        ? input.actionId
        : input.kind === "answer-question"
          ? input.questionId
          : input.requestId,
  ]);
const pending = (receipt: HumanMutationReceipt) =>
  receipt.status === "accepted" || receipt.status === "unknown";

/** Shared across Team/Inbox. Persist before dispatch; uncertain work is only inspected. */
export class HumanActions {
  private readonly records: Map<string, HumanActionRecord>;
  private readonly inFlight = new Map<string, Promise<HumanMutationReceipt>>();
  private readonly receiptChecks = new Map<string, Promise<HumanMutationReceipt>>();
  private readonly listeners = new Set<() => void>();
  constructor(
    private readonly transport: HumanActionTransport,
    private readonly store: HumanActionStore,
    private readonly newId: () => string,
  ) {
    const records = store.read();
    for (const record of records) {
      if (
        !record.mutationId ||
        record.key !== actionKey(record.input) ||
        record.receipt.mutationId !== record.mutationId ||
        !["accepted", "unknown", "resolved", "rejected"].includes(record.receipt.status) ||
        (record.offeredAt !== undefined && typeof record.offeredAt !== "string")
      )
        throw new Error("Couldn’t read saved action progress.");
    }
    this.records = new Map(records.map((record) => [record.key, record]));
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  /** Inspect saved progress without creating or replaying any mutation. */
  getSavedInputs = (): ReadonlyArray<HumanActionRecord> => [...this.records.values()];
  get = (input: HumanMutation): HumanActionRecord | null => {
    // A new snapshot revision cannot bypass an uncertain action on the same item.
    for (const record of this.records.values()) {
      if (pending(record.receipt) && actionEntityKey(record.input) === actionEntityKey(input))
        return record;
    }
    return this.records.get(actionKey(input)) ?? null;
  };
  private save(record: HumanActionRecord): void {
    const next = new Map(this.records);
    next.set(record.key, record);
    this.store.write([...next.values()]);
    this.records.set(record.key, record);
    for (const listener of this.listeners) listener();
  }
  private apply(record: HumanActionRecord, receipt: HumanMutationReceipt): HumanMutationReceipt {
    const latest = this.records.get(record.key);
    // A late admission response cannot overwrite a terminal receipt or a newer attempt.
    if (latest?.mutationId !== record.mutationId)
      return {
        mutationId: record.mutationId,
        status: "unknown",
        explanation: "This item has a newer action. Check its current progress.",
      };
    if (!pending(latest.receipt)) return latest.receipt;
    const checked =
      receipt.mutationId === record.mutationId &&
      typeof receipt.explanation === "string" &&
      ["accepted", "unknown", "resolved", "rejected"].includes(receipt.status)
        ? receipt
        : {
            mutationId: record.mutationId,
            status: "unknown" as const,
            explanation: "Couldn’t confirm this action. Check progress before trying again.",
          };
    this.save({ ...record, receipt: checked });
    return checked;
  }
  submit = (input: HumanMutation, offeredAt?: string): Promise<HumanMutationReceipt> => {
    const existing = this.get(input);
    if (existing && pending(existing.receipt) && this.inFlight.has(existing.key))
      return this.inFlight.get(existing.key)!;
    if (existing && pending(existing.receipt))
      return this.reconcile(input, new AbortController().signal);
    if (existing?.receipt.status === "resolved") return Promise.resolve(existing.receipt);
    // A refusal can only be retried after a fresh authoritative offer. Legacy records
    // without freshness fail closed for this exact target rather than guessing.
    if (
      existing?.receipt.status === "rejected" &&
      (offeredAt === undefined ||
        existing.offeredAt === undefined ||
        existing.offeredAt === offeredAt)
    )
      return Promise.resolve(existing.receipt);
    const mutationId = this.newId();
    if (!mutationId) throw new Error("Couldn’t save the action identity.");
    const record: HumanActionRecord = {
      key: actionKey(input),
      mutationId,
      input,
      ...(offeredAt !== undefined ? { offeredAt } : {}),
      receipt: { mutationId, status: "unknown", explanation: "Sending…" },
    };
    // A failed local save is a definite no-send; never dispatch without a durable identity.
    this.save(record);
    const operation = Promise.resolve()
      .then(() => this.transport.mutate(mutationId, input))
      .then((receipt) => this.apply(record, receipt))
      .catch(() =>
        this.apply(record, {
          mutationId,
          status: "unknown",
          explanation: "Couldn’t confirm this action. Checking progress…",
        }),
      )
      .finally(() => {
        if (this.inFlight.get(record.key) === operation) this.inFlight.delete(record.key);
      });
    this.inFlight.set(record.key, operation);
    return operation;
  };
  reconcile = (input: HumanMutation, signal: AbortSignal): Promise<HumanMutationReceipt> => {
    const record = this.get(input);
    if (!record) return Promise.reject(new Error("There is no saved action to check."));
    if (!pending(record.receipt)) return Promise.resolve(record.receipt);
    const current = this.receiptChecks.get(record.key);
    if (current) return current;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) controller.abort();
    const timeout = setTimeout(abort, 10_000);
    const operation = Promise.resolve()
      .then(() => {
        if (controller.signal.aborted) throw new Error("Receipt check stopped.");
        return abortable(
          this.transport.receipt(record.mutationId, controller.signal),
          controller.signal,
        );
      })
      .then((receipt) => this.apply(record, receipt))
      .catch(() => record.receipt)
      .finally(() => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
        this.receiptChecks.delete(record.key);
      });
    this.receiptChecks.set(record.key, operation);
    return operation;
  };
}

/** The shell supplies the exact authenticated viewer ID and its own browser storage. */
export function browserHumanActionStore(
  storage: Pick<Storage, "getItem" | "setItem">,
  viewerId: string,
): HumanActionStore {
  if (!viewerId) throw new Error("Action storage needs the signed-in person.");
  const key = `turnless:human-actions:v0:${encodeURIComponent(viewerId)}`;
  return {
    read() {
      const saved = storage.getItem(key);
      if (saved === null) return [];
      const parsed: unknown = JSON.parse(saved);
      if (!Array.isArray(parsed)) throw new Error("Couldn’t read saved action progress.");
      return parsed as ReadonlyArray<HumanActionRecord>;
    },
    write(records) {
      storage.setItem(key, JSON.stringify(records));
    },
  };
}

// Receipt reads are safe to query again if a transport ignores cancellation.
function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("Receipt check stopped."));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
