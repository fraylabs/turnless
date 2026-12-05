import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import { CheckIcon } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import type { HumanActions } from "./actions";
import type { HumanMutation } from "./ports";

/** "Approve" → "Approved": what the button says once the action has landed. */
function doneLabel(label: string): string {
  const known: Record<string, string> = {
    Approve: "Approved",
    Decline: "Declined",
    Done: "Done",
    "Start this": "Started",
    Send: "Sent",
    "Can’t do this": "Sent",
    Reply: "Replied",
    Fix: "Fixed",
  };
  return known[label] ?? "Done";
}

const SAVE_FAILED = "Couldn’t save that. Try again. Nothing will be sent twice.";

/**
 * Same controller/store powers fixes and exact question/approval actions. One state
 * at a time: the label, then "Sending…", then "✓ Approved". A manual Check progress
 * appears only once the automatic checks have given up.
 */
export function ActionButton({
  input,
  actions,
  label,
  onRefresh,
  offeredAt,
  disabled = false,
  primary = false,
  size = "sm",
  singleControl = false,
}: {
  readonly input: HumanMutation;
  readonly actions: HumanActions;
  readonly label: string;
  readonly onRefresh: () => void;
  readonly offeredAt?: string;
  readonly disabled?: boolean;
  readonly primary?: boolean;
  /** "xs" inside the Inbox's banner cards, matching T3's approval row. */
  readonly size?: "xs" | "sm";
  /** Reuse the main button for manual receipt checks in compact user-facing cards. */
  readonly singleControl?: boolean;
}) {
  const record = useSyncExternalStore(
    actions.subscribe,
    () => actions.get(input),
    () => null,
  );
  const [failure, setFailure] = useState<string | null>(null);
  const [checks, setChecks] = useState(0);
  const status = record?.receipt.status;
  const isPending = status === "accepted" || status === "unknown";
  const waitForFreshOffer =
    status === "rejected" &&
    (offeredAt === undefined || record?.offeredAt === undefined || record.offeredAt === offeredAt);
  const poll = useEffectEvent(async (signal: AbortSignal) => {
    const receipt = await actions.reconcile(input, signal);
    if (!signal.aborted && (receipt.status === "resolved" || receipt.status === "rejected"))
      onRefresh();
  });
  // At most five automatic checks; then keep a plain manual receipt check available.
  const checksExhausted = isPending && checks >= 5;
  useEffect(() => {
    if (!isPending || checks >= 5 || !record?.mutationId) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    const timer = setTimeout(() => {
      void poll(controller.signal).finally(() => {
        if (!controller.signal.aborted) setChecks((count) => count + 1);
      });
    }, 2000);
    return () => {
      clearTimeout(timer);
      clearTimeout(timeout);
      controller.abort();
    };
  }, [isPending, checks, record?.mutationId]);
  const check = () => {
    setFailure(null);
    void actions
      .reconcile(input, new AbortController().signal)
      .then((receipt) => {
        if (receipt.status === "resolved" || receipt.status === "rejected") onRefresh();
      })
      .catch(() => setFailure(SAVE_FAILED));
  };
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        size={size}
        // Sending and sent read as the primary action, never pale on pale.
        variant={primary || isPending || status === "resolved" ? "default" : "outline"}
        className={isPending || status === "resolved" ? "disabled:opacity-80" : undefined}
        disabled={
          disabled ||
          ((!checksExhausted || !singleControl) &&
            (isPending || status === "resolved" || waitForFreshOffer))
        }
        onClick={() => {
          if (checksExhausted && singleControl) {
            check();
            return;
          }
          if (disabled || isPending || status === "resolved" || waitForFreshOffer) return;
          setFailure(null);
          setChecks(0);
          try {
            void actions
              .submit(input, offeredAt)
              .then((receipt) => {
                if (receipt.status === "resolved" || receipt.status === "rejected") onRefresh();
              })
              .catch(() => setFailure(SAVE_FAILED));
          } catch {
            setFailure(SAVE_FAILED);
          }
        }}
      >
        <span
          key={status ?? "idle"}
          className={
            status
              ? "tl-label-swap inline-flex items-center gap-1"
              : "inline-flex items-center gap-1"
          }
        >
          {status === "resolved" ? (
            <>
              <CheckIcon aria-hidden className="size-3.5" />
              {doneLabel(label)}
            </>
          ) : checksExhausted && singleControl ? (
            "Check progress"
          ) : isPending ? (
            <>
              <Spinner className="size-3.5" />
              Sending…
            </>
          ) : (
            label
          )}
        </span>
      </Button>
      {checksExhausted && !singleControl ? (
        <Button size={size} variant="outline" onClick={check}>
          Check progress
        </Button>
      ) : null}
      {failure ? (
        <span role="alert" className="text-xs text-destructive-foreground">
          {failure}
        </span>
      ) : status === "rejected" && record ? (
        <span role="status" className="text-xs text-muted-foreground">
          {record.receipt.explanation}
        </span>
      ) : null}
    </span>
  );
}
