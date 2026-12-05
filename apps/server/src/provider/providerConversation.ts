// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/**
 * The CLI's own conversation behind a provider resume cursor: Claude's session ID or
 * Codex's thread ID. Null when the cursor doesn't name one yet. Context a
 * conversation was given stays in it until it compacts, so it is given once per
 * conversation.
 */
export function providerConversation(cursor: unknown): string | null {
  if (!cursor || typeof cursor !== "object") return null;
  const { resume, threadId } = cursor as { resume?: unknown; threadId?: unknown };
  // Claude cursors carry `resume` (and our own threadId); Codex cursors only `threadId`.
  if (typeof resume === "string" && resume) return resume;
  if (!("resume" in cursor) && typeof threadId === "string" && threadId) return threadId;
  return null;
}
