// @effect-diagnostics nodeBuiltinImport:off - Reads the local catalog synchronously at native message admission and session start.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import { isTurnlessBoardRoot } from "./AutoProjectBoards.ts";
import { conversationKindRecord } from "./ConversationKind.ts";

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal("turnless.board-view.v2"),
      projects: Schema.Array(
        Schema.Struct({ projectId: Schema.String, title: Schema.String, database: Schema.String }),
      ),
    }),
  ),
);

/** A new catalog read at admission; old contact settings confer no access. */
export function boardMessageProjects(
  root: string | undefined,
  source: string,
): ReadonlySet<string> {
  const projects = new Set([source]);
  if (!isTurnlessBoardRoot(root)) return projects;
  try {
    const file = NodePath.join(root, "board-view.json");
    if (
      !NodeFS.lstatSync(file).isFile() ||
      NodeFS.realpathSync(file) !== file ||
      (NodeFS.statSync(file).mode & 0o077) !== 0
    )
      return projects;
    const catalog = decode(NodeFS.readFileSync(file, "utf8"));
    const database = catalog.projects.find((p) => p.projectId === source)?.database;
    if (
      !database ||
      !NodePath.isAbsolute(database) ||
      !NodeFS.lstatSync(database).isFile() ||
      NodeFS.realpathSync(database) !== database
    )
      return projects;
    for (const entry of catalog.projects)
      if (entry.database === database) projects.add(entry.projectId);
  } catch {
    // An unavailable catalog never opens another project's native messages.
  }
  return projects;
}

/**
 * Whether a thread is a Board seat: an active roster member on a Board the catalog
 * lists, which Turnless drives, rather than one of the user's own chats. Read-only and
 * synchronous, for a session start; a Board that can't be read doesn't make a seat.
 * Reads the conversation's kind.
 */
export function isBoardSeat(root: string | undefined, threadId: string): boolean {
  return conversationKindRecord(threadId, root).seat;
}

/**
 * Whether a thread is a character: an active Board seat whose kind is character,
 * not an agent (a one-shot worker hired for a single brief). Characters keep their
 * own memory; agents don't.
 */
export function isBoardCharacter(root: string | undefined, threadId: string): boolean {
  const record = conversationKindRecord(threadId, root);
  return record.seat && record.kind === "character";
}
