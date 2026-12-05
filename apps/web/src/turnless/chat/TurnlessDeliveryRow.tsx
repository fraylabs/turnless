import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "../../lib/utils";
import { TeamCharacter, useTeamAgents } from "../human/TeamCharacter";
import { deliverySentence, tildeHome, type TurnlessDelivery } from "./TaskMessage.logic";

/**
 * A Turnless delivery in an agent's chat: one centred, muted line saying what
 * Turnless gave the agent, with the exact text it received behind a disclosure.
 * Never a message bubble: the person didn't write it.
 */
export function TurnlessDeliveryRow({
  delivery,
  text,
  threadId,
}: {
  readonly delivery: TurnlessDelivery;
  readonly text: string;
  readonly threadId: string | null;
}) {
  const [open, setOpen] = useState(false);
  const team = useTeamAgents();
  const agent = (threadId ? team.byId.get(threadId)?.name : undefined) ?? "the agent";
  return (
    <div className="flex flex-col items-center gap-2 py-2" data-turnless-delivery={delivery.kind}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex max-w-full items-center gap-1.5 rounded-full px-2 py-0.5 text-xs text-muted-foreground outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <TeamCharacter id={threadId} size={14} />
        <span className="truncate">
          {deliverySentence(delivery, agent)}
          {delivery.chose ? `: ${delivery.chose}` : delivery.title ? ` · ${delivery.title}` : ""}
        </span>
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
        />
      </button>
      {open ? (
        <section aria-label={`What ${agent} received`} className="w-full">
          <p className="mb-1 text-center text-[11px] text-muted-foreground">
            What {agent} received
          </p>
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-muted/30 px-4 py-3 font-mono text-xs leading-relaxed">
            {tildeHome(text)}
          </pre>
        </section>
      ) : null}
    </div>
  );
}
