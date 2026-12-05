import { ClipboardListIcon, MessageCircleQuestionIcon, RotateCwIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui/collapsible";
import { parseTurnlessTaskMessage, taskMessageLabel } from "./TaskMessage.logic";

/**
 * Renders a Turnless task message as the brief a person reads: a plain label and
 * title, the brief through T3's own message renderer, and the agent-only protocol
 * folded under Details. Any other message renders exactly as T3 would.
 */
export function TurnlessMessageBody({
  text,
  renderText,
}: {
  readonly text: string;
  readonly renderText: (text: string) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const task = parseTurnlessTaskMessage(text);
  if (!task) return <>{renderText(text)}</>;
  const Icon =
    task.kind === "assignment"
      ? ClipboardListIcon
      : task.kind === "resume"
        ? RotateCwIcon
        : MessageCircleQuestionIcon;
  return (
    <div className="flex flex-col gap-2" data-turnless-task-message={task.kind}>
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <Icon aria-hidden className="size-3.5 shrink-0" />
        <span className="shrink-0 font-medium">{taskMessageLabel(task.kind)}</span>
        {task.title ? (
          <>
            <span aria-hidden>·</span>
            <span className="min-w-0 truncate font-medium text-foreground/85">{task.title}</span>
          </>
        ) : null}
      </div>
      {task.body ? renderText(task.body) : null}
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="cursor-pointer rounded-sm text-xs text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          {open ? "Hide details" : "Details"}
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="mt-1 flex flex-col gap-1 rounded-md bg-muted/40 px-2 py-1.5 font-mono text-[11px] text-muted-foreground">
            <span>
              Task {task.taskId} · version {task.version}
            </span>
            {task.details.map((line) => (
              <span key={line} className="whitespace-pre-wrap break-words">
                {line}
              </span>
            ))}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}
