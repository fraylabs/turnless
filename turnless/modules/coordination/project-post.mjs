// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Called only after the host has verified the native caller and project. Neither
// identity nor project is a message-tool argument. Historical messages are not bound here.
export function postProjectMessage(store, principal, input, { notify = true } = {}) {
  if (
    !principal ||
    typeof principal.actor !== "string" ||
    !principal.actor ||
    typeof principal.projectId !== "string" ||
    !principal.projectId
  )
    throw Error("Verified project principal required");
  if (
    !input ||
    Object.keys(input).some((key) => !["id", "title", "body", "parentId"].includes(key))
  )
    throw Error("Unsupported project post field");
  return store.tx(() => {
    const actor = store.resolveRecipient(principal.actor);
    if (actor !== principal.actor) throw Error("Exact native actor required");
    if (
      input.id &&
      store.db.prepare("SELECT 1 FROM messages WHERE id=?").get(input.id) &&
      !store.db
        .prepare("SELECT 1 FROM turnless_coordination_messages WHERE message_id=?")
        .get(input.id)
    )
      throw Error("Historical message requires explicit carry-forward");
    if (input.parentId) {
      const parent = store.db
        .prepare(`SELECT p.project_id,p.revision,p.eligible,m.revision AS current_revision
        FROM turnless_coordination_messages p JOIN messages m ON m.id=p.message_id
        WHERE p.message_id=?`)
        .get(input.parentId);
      if (
        !parent ||
        (notify && parent.eligible !== 1) ||
        parent.project_id !== principal.projectId ||
        parent.revision !== parent.current_revision
      )
        throw Error("Reply target outside current project");
    }
    // The core requires a recipient. Self-addressing retains that schema without
    // queuing a legacy wake; Jev, not the posting agent, selects downstream delivery.
    const result = store.post({ ...input, author: actor, recipients: [actor] });
    const existing = store.db
      .prepare("SELECT * FROM turnless_coordination_messages WHERE message_id=?")
      .get(result.id);
    if (
      existing &&
      (existing.project_id !== principal.projectId ||
        existing.revision !== result.revision ||
        existing.eligible !== Number(notify))
    )
      throw Error("Project binding conflict");
    if (!existing)
      store.db
        .prepare(`INSERT INTO turnless_coordination_messages
      (message_id,revision,project_id,eligible) VALUES(?,?,?,?)`)
        .run(result.id, result.revision, principal.projectId, Number(notify));
    return result;
  });
}
