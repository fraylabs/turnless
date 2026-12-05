// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
export function relayMeetingLink(
  local: BoardStore,
  remote: BoardStore,
  link: {
    link: string;
    to: string;
    sender: { actor: string; standIn: string; projectId: string; title: string };
    recipient: { actor: string; standIn: string; projectId: string; title: string };
  },
  meeting: string,
  messageId: string,
  actor: string,
): { id: string; to: string; delivery: string; urgency: string } | null;
