// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { bindMeetingLink, finishMeetingLink, prepareMeetingLink } from "./meetings.mjs";
import { linkedMessageId, sendLinkedMessage } from "./messages.mjs";

// Both Boards and link seats are resolved by the host from message-link.json.
// The source message's ID gives retries one stable linked message.
export function relayMeetingLink(local, remote, link, meeting, messageId, actor) {
  const prepared = prepareMeetingLink(local, meeting, messageId, actor);
  if (!prepared) return null;
  const inputId = `meeting:${meeting}:${messageId}`;
  // sendLinkedMessage below derives the same ID from the same inputs.
  const id = linkedMessageId(link.sender.standIn, link.recipient.standIn, inputId, null);
  local.tx(() => {
    local.register([{ id: link.recipient.standIn, title: link.recipient.title }]);
    bindMeetingLink(local, meeting, messageId, actor, id);
    if (!local.db.prepare("SELECT 1 FROM messages WHERE id=?").get(id)) {
      local.post({
        id,
        title: prepared.title,
        body: prepared.body,
        author: link.sender.actor,
        recipients: [link.recipient.standIn],
        metadata: { audience: "seat", urgency: "normal", link: link.link },
      });
      local.db
        .prepare("INSERT INTO turnless_coordination_messages VALUES(?,1,?,0)")
        .run(id, link.sender.projectId);
    }
  });
  const result = sendLinkedMessage(local, remote, link, {
    id: inputId,
    title: prepared.title,
    body: prepared.body,
    urgency: "normal",
  });
  finishMeetingLink(local, meeting, messageId, actor, result.id);
  return result;
}
