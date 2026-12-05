import type { InboxDeliveryStatus } from "@t3tools/contracts";
import { describeDeliveryProblem } from "@t3tools/shared/humanProblem";
import * as Effect from "effect/Effect";
import { useCallback, useEffect, useState } from "react";
import { Button } from "../../components/ui/button";
import { PrimaryEnvironmentHttpClient } from "../../environments/primary/httpClient";
import { runPrimaryHttp } from "../../lib/runtime";
import { ProblemDetails } from "./ProblemDetails";

const readStatus = () =>
  runPrimaryHttp(
    PrimaryEnvironmentHttpClient.pipe(
      Effect.flatMap((client) => client.coordinator.getDeliveryStatus({ headers: {} })),
    ),
  );
const runFix = (id: string) =>
  runPrimaryHttp(
    PrimaryEnvironmentHttpClient.pipe(
      Effect.flatMap((client) => client.coordinator.fixDelivery({ headers: {}, payload: { id } })),
    ),
  );

/** Service failures only. Agent incidents already have a sidebar row and recovery card. */
export function DeliveryHealth() {
  const [status, setStatus] = useState<InboxDeliveryStatus | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  const [fixing, setFixing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const refresh = useCallback(() => {
    readStatus().then(
      (next) => {
        setStatus(next);
        setUnreachable(false);
      },
      () => setUnreachable(true),
    );
  }, []);
  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => window.clearInterval(timer);
  }, [refresh]);
  if (unreachable && !status) return null;
  if (!status || status.state === "off" || status.state === "delivering") return null;
  const [first, ...rest] = status.problems.filter((problem) => !problem.incident);
  if (!first) return null;
  const { sentence, raw } = describeDeliveryProblem(first);
  const fix = first.fix;
  return (
    <div
      className="mt-1 flex flex-col gap-1 rounded-md px-2 py-1.5 text-xs"
      role="status"
      aria-live="polite"
    >
      <p className="text-amber-700 dark:text-amber-400">
        {sentence}
        {rest.length ? ` · ${rest.length} more` : ""}
      </p>
      <ProblemDetails raw={raw} />
      {first.instruction ? <p className="text-muted-foreground">{first.instruction}</p> : null}
      {fix ? (
        <Button
          size="xs"
          variant="outline"
          className="self-start"
          disabled={fixing}
          onClick={() => {
            setFixing(true);
            runFix(fix.id)
              .then(
                (result) => setNote(result.message),
                () => setNote("Couldn’t fix it. Try again."),
              )
              .finally(() => {
                setFixing(false);
                refresh();
              });
          }}
        >
          {fixing ? "Fixing…" : fix.label}
        </Button>
      ) : null}
      {note && note !== first.cause && note !== sentence && note !== first.instruction ? (
        <p className="text-muted-foreground">{note}</p>
      ) : null}
    </div>
  );
}
