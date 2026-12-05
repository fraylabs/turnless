import { Link } from "@tanstack/react-router";
import { MessageSquareIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { formatWhen } from "./time";

/** Character · agent · side (only with more than one Board) · project (only with more than one) · time, and a hover chat icon. */
export function InboxByline({
  character,
  who,
  side,
  projectName,
  at,
  now,
  chat,
}: {
  readonly character?: ReactNode;
  readonly who: string;
  readonly side?: string | null;
  readonly projectName?: string | null;
  readonly at: string | null;
  readonly now: number;
  readonly chat?: { readonly environmentId: string; readonly threadId: string } | null;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      {character}
      <span className="truncate font-medium text-foreground/80">{who}</span>
      {side ? (
        <>
          <span aria-hidden className="mx-0.5">
            ·
          </span>
          <span className="shrink-0">{side}</span>
        </>
      ) : null}
      {projectName ? (
        <>
          <span aria-hidden className="mx-0.5">
            ·
          </span>
          <span className="truncate">{projectName}</span>
        </>
      ) : null}
      {at ? (
        <>
          <span aria-hidden className="mx-0.5">
            ·
          </span>
          <span className="shrink-0">{formatWhen(at, now)}</span>
        </>
      ) : null}
      {chat ? <ChatIconLink {...chat} className="ml-auto" /> : null}
    </div>
  );
}

/** The one way into a chat from a list: a small icon on hover or focus. */
export function ChatIconLink({
  environmentId,
  threadId,
  className,
}: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/$environmentId/$threadId"
            params={{ environmentId, threadId }}
            aria-label="Open chat"
            onClick={(event) => event.stopPropagation()}
            className={cn(
              "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 outline-none transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/inbox-card:opacity-100 group-hover/row:opacity-100",
              className,
            )}
          />
        }
      >
        <MessageSquareIcon aria-hidden className="size-3.5" />
      </TooltipTrigger>
      <TooltipPopup side="top">Open chat</TooltipPopup>
    </Tooltip>
  );
}
