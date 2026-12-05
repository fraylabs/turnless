import { memo, useState } from "react";
import { CornerDownRightIcon, ListEndIcon, PencilIcon, Trash2Icon } from "lucide-react";
import type { MessageId, OrchestrationQueuedMessage } from "@t3tools/contracts";

import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

const queuedLabel = (message: OrchestrationQueuedMessage) => {
  if (message.text.trim().length > 0) return message.text;
  const count = message.attachments.length;
  return `${count} attachment${count === 1 ? "" : "s"}`;
};

/**
 * Messages held server-side while a turn runs. They start in order, one per
 * turn, when the running turn completes. Each can be sent now (steering the
 * running turn), edited or cancelled until then.
 */
export const QueuedMessageChips = memo(function QueuedMessageChips({
  queuedMessages,
  disabled,
  onSendNow,
  onEdit,
  onRemove,
}: {
  readonly queuedMessages: ReadonlyArray<OrchestrationQueuedMessage>;
  readonly disabled?: boolean;
  readonly onSendNow: (messageId: MessageId) => void;
  readonly onEdit: (messageId: MessageId, text: string) => void;
  readonly onRemove: (messageId: MessageId) => void;
}) {
  const [editing, setEditing] = useState<{ id: MessageId; text: string } | null>(null);
  if (queuedMessages.length === 0) {
    return null;
  }
  const saveEdit = () => {
    if (!editing) return;
    const original = queuedMessages.find((entry) => entry.messageId === editing.id);
    if (original && editing.text.trim().length > 0 && editing.text !== original.text) {
      onEdit(editing.id, editing.text);
    }
    setEditing(null);
  };

  return (
    <div data-chat-queued-messages="true" className="mb-2 flex flex-col gap-1.5">
      <div className="px-1 text-xs text-muted-foreground">
        Queued: {queuedMessages.length === 1 ? "runs" : "run in order"} after the current turn
      </div>
      {queuedMessages.map((queuedMessage) =>
        editing?.id === queuedMessage.messageId ? (
          <div
            key={queuedMessage.messageId}
            className="flex flex-col gap-1.5 rounded-xl border border-border/60 bg-card/95 p-2 shadow-sm backdrop-blur"
          >
            <Textarea
              autoFocus
              aria-label="Edit queued message"
              value={editing.text}
              onChange={(event) => setEditing({ ...editing, text: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  saveEdit();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  setEditing(null);
                }
              }}
            />
            <div className="flex justify-end gap-1.5">
              <Button size="xs" variant="ghost" onClick={() => setEditing(null)}>
                Cancel
              </Button>
              <Button size="xs" disabled={disabled} onClick={saveEdit}>
                Save
              </Button>
            </div>
          </div>
        ) : (
          <div
            key={queuedMessage.messageId}
            className="flex items-center gap-2.5 rounded-xl border border-border/60 bg-card/95 py-1.5 pr-1.5 pl-3.5 shadow-sm backdrop-blur"
          >
            <ListEndIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span
              className="min-w-0 flex-1 truncate text-sm text-foreground/90"
              title={queuedMessage.text}
            >
              {queuedLabel(queuedMessage)}
            </span>
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled}
              title="Send now, steering the running turn"
              onClick={() => onSendNow(queuedMessage.messageId)}
            >
              <CornerDownRightIcon className="size-3.5" />
              Send now
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={disabled}
              aria-label="Edit queued message"
              title="Edit"
              onClick={() =>
                setEditing({ id: queuedMessage.messageId, text: queuedMessage.text })
              }
            >
              <PencilIcon className="size-3.5" />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={disabled}
              aria-label="Cancel queued message"
              title="Cancel"
              onClick={() => onRemove(queuedMessage.messageId)}
            >
              <Trash2Icon className="size-3.5" />
            </Button>
          </div>
        ),
      )}
    </div>
  );
});
