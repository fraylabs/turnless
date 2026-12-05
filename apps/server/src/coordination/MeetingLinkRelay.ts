// @effect-diagnostics nodeBuiltinImport:off - The link is private host configuration.
// @effect-diagnostics preferSchemaOverJson:off - Decode the parsed value with MessageLinkConfig.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import { openExistingBoardStore } from "@turnless/board-engine";
import { relayMeetingLink } from "../../../../turnless/modules/coordination/meeting-link.mjs";
import { MESSAGE_LINK_FILE, MessageLinkConfig, linkName, linkStandIn } from "../mcp/MessageLink.ts";

/** Resolve the peer only when one configured seat belongs to this Board. */
export function meetingLinkForBoard(
  root: string,
  projectId: string,
  boards: ReadonlyArray<{ projectId: string; database: string }>,
  threads: ReadonlyArray<{ id: string; projectId: string; archivedAt: string | null }>,
): { alias: string; actor: string; title: string } | undefined {
  const file = NodePath.join(root, MESSAGE_LINK_FILE);
  if (!NodeFS.existsSync(file)) return undefined;
  const stat = NodeFS.statSync(file);
  if (
    !stat.isFile() ||
    (stat.mode & 0o077) !== 0 ||
    NodeFS.realpathSync(file) !== NodePath.resolve(file)
  )
    throw new Error("Meeting link configuration must be a private regular file");
  const config = Schema.decodeUnknownSync(MessageLinkConfig)(
    JSON.parse(NodeFS.readFileSync(file, "utf8")),
  );
  const database = boards.find((b) => b.projectId === projectId)?.database;
  if (!database) return undefined;
  const local = config.seats.filter((seat) =>
    threads.some(
      (thread) =>
        thread.id === seat.threadId &&
        thread.archivedAt === null &&
        boards.some((b) => b.projectId === thread.projectId && b.database === database),
    ),
  );
  if (local.length !== 1) return undefined;
  const peer = config.seats.find((seat) => seat !== local[0]);
  if (
    !peer ||
    !threads.some(
      (thread) =>
        thread.id === peer.threadId &&
        thread.archivedAt === null &&
        boards.some((b) => b.projectId === thread.projectId && b.database !== database),
    )
  )
    return undefined;
  return { alias: peer.alias, actor: linkStandIn(peer), title: peer.title };
}

/** Retry only the one configured cross-Board link; never route an arbitrary actor. */
export function relayMeetingOutbox(
  root: string,
  boards: ReadonlyArray<{ projectId: string; database: string }>,
  threads: ReadonlyArray<{ id: string; projectId: string; archivedAt: string | null }>,
): void {
  const file = NodePath.join(root, MESSAGE_LINK_FILE);
  if (!NodeFS.existsSync(file)) return;
  const stat = NodeFS.statSync(file);
  if (
    !stat.isFile() ||
    (stat.mode & 0o077) !== 0 ||
    NodeFS.realpathSync(file) !== NodePath.resolve(file)
  )
    throw new Error("Meeting link configuration must be a private regular file");
  const config = Schema.decodeUnknownSync(MessageLinkConfig)(
    JSON.parse(NodeFS.readFileSync(file, "utf8")),
  );
  for (const [self, peer] of [config.seats, [config.seats[1], config.seats[0]]] as const) {
    const localThread = threads.find((t) => t.id === self.threadId && t.archivedAt === null);
    const remoteThread = threads.find((t) => t.id === peer.threadId && t.archivedAt === null);
    const localBoard = boards.find((b) => b.projectId === localThread?.projectId);
    const remoteBoard = boards.find((b) => b.projectId === remoteThread?.projectId);
    if (
      !localThread ||
      !remoteThread ||
      !localBoard ||
      !remoteBoard ||
      NodeFS.realpathSync(localBoard.database) === NodeFS.realpathSync(remoteBoard.database)
    )
      continue;
    const local = openExistingBoardStore({ path: localBoard.database, readOnly: false });
    try {
      const remote = openExistingBoardStore({ path: remoteBoard.database, readOnly: false });
      try {
        const has = local.db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_meeting_link_outbox'",
          )
          .get();
        if (!has) continue;
        const sender = local.db
          .prepare<{ actor: string }>(
            "SELECT actor FROM turnless_task_members WHERE project_id=? AND native_thread_id=?",
          )
          .get(localThread.projectId, self.threadId);
        const recipient = remote.db
          .prepare<{ actor: string }>(
            "SELECT actor FROM turnless_task_members WHERE project_id=? AND native_thread_id=?",
          )
          .get(remoteThread.projectId, peer.threadId);
        if (!sender || !recipient) continue;
        const actor = linkStandIn(peer);
        const rows = local.db
          .prepare<{ meeting_id: string; message_id: string }>(
            "SELECT meeting_id,message_id FROM turnless_meeting_link_outbox WHERE actor=? AND state='queued' ORDER BY rowid",
          )
          .all(actor);
        for (const row of rows) {
          try {
            relayMeetingLink(
              local,
              remote,
              {
                link: linkName(config),
                to: peer.alias,
                sender: {
                  actor: sender.actor,
                  standIn: linkStandIn(self),
                  projectId: localThread.projectId,
                  title: self.title,
                },
                recipient: {
                  actor: recipient.actor,
                  standIn: actor,
                  projectId: remoteThread.projectId,
                  title: peer.title,
                },
              },
              row.meeting_id,
              row.message_id,
              actor,
            );
          } catch {
            /* Leave this row queued; later rows can still be relayed. */
          }
        }
      } finally {
        remote.close();
      }
    } finally {
      local.close();
    }
  }
}
