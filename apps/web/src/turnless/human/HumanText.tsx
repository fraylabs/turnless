import type { EnvironmentId, TurnlessMemoryDecision } from "@t3tools/contracts";
import { Fragment, useEffect, useState } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { humanizeStamps } from "./time";

const DECISION_REF = /\b(d-\d+)\b/g;

// Decisions change rarely; one read per environment serves every screen.
const cache = new Map<string, Promise<ReadonlyMap<string, TurnlessMemoryDecision>>>();

function useDecisions(): ReadonlyMap<string, TurnlessMemoryDecision> {
  const environmentId = usePrimaryEnvironmentId();
  const read = useAtomCommand(turnlessHumanEnvironment.memoryDecisions, { reportFailure: false });
  const [decisions, setDecisions] = useState<ReadonlyMap<string, TurnlessMemoryDecision>>(
    () => new Map(),
  );
  useEffect(() => {
    if (!environmentId) return;
    let live = true;
    const key = environmentId as string;
    let pending = cache.get(key);
    if (!pending) {
      pending = read({
        environmentId: environmentId as EnvironmentId,
        input: { includeSuperseded: true },
      }).then(
        (result) =>
          new Map(
            result._tag === "Success"
              ? result.value.decisions.map((decision) => [decision.id, decision] as const)
              : [],
          ),
      );
      cache.set(key, pending);
      // Refresh on the next mount after a minute.
      setTimeout(() => cache.delete(key), 60_000);
    }
    void pending.then((map) => {
      if (live) setDecisions(map);
    });
    return () => {
      live = false;
    };
  }, [environmentId, read]);
  return decisions;
}

/** The first few words of a decision, for a chip. */
const shortTitle = (text: string) => {
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  return words.length > 6 ? `${words.slice(0, 6).join(" ")}…` : words.join(" ");
};

/**
 * Agent-written text, presented for a person: ISO stamps become local times, and
 * a decision ID ("d-4") becomes a chip naming the decision.
 */
export function HumanText({ text, now }: { readonly text: string; readonly now: number }) {
  const decisions = useDecisions();
  // Split keeps the IDs at odd positions; keys are each piece's offset in the text.
  const pieces = humanizeStamps(text, now).split(DECISION_REF);
  const parts = pieces.map((part, index) => ({
    part,
    isRef: index % 2 === 1,
    key: String(pieces.slice(0, index).reduce((sum, earlier) => sum + earlier.length, 0)),
  }));
  return (
    <>
      {parts.map(({ part, isRef, key }) => {
        const decision = isRef ? decisions.get(part) : undefined;
        if (!decision) return <Fragment key={key}>{part}</Fragment>;
        return (
          <Tooltip key={key}>
            <TooltipTrigger
              render={
                <span className="mx-0.5 inline-flex max-w-56 items-center truncate rounded-md bg-muted px-1.5 align-baseline text-[0.92em] text-foreground/80" />
              }
            >
              {shortTitle(decision.text)}
            </TooltipTrigger>
            <TooltipPopup side="top" className="max-w-72">
              {decision.text}
            </TooltipPopup>
          </Tooltip>
        );
      })}
    </>
  );
}
