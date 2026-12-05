// @effect-diagnostics nodeBuiltinImport:off - Reads Board rosters synchronously at session start and at the MCP boundary.
/**
 * Every conversation has exactly one kind, assigned when it is made:
 *
 * - chat: the user talking to a model. No role, no memory. A chat made after kinds
 *   landed starts from the home folder and reaches nothing of the company's (no
 *   vault, no Board, no logins); nothing from the Board is sent to it.
 * - agent: one piece of work, owned by the character who started it. An
 *   agent.run thread, or a one-shot (ephemeral) hire.
 * - character: memory, a folder, jobs and messages from the Board. A roster seat.
 *
 * The kind is stored on every conversation (conversation_kinds, migration 067)
 * and every rule reads it through `conversationKind`.
 *
 * Conversations made before kinds were backfilled as legacy: a legacy chat keeps
 * their reach, folder and memory. Companies can also opt new chats into legacy access.
 *
 * @module ConversationKind
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { openExistingBoardStore } from "@turnless/board-engine";
import type { ConversationKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { isTurnlessBoardRoot } from "./AutoProjectBoards.ts";
import { isAgentRunThreadId } from "../mcp/agentRunSeats.ts";

export type { ConversationKind };

/**
 * A chat cannot start an agent. The one switch; the user may
 * change it. Only chats made after kinds landed are held to it.
 */
export const CHAT_CAN_START_AGENT: boolean = false;

/** What is stored for a conversation: its kind, and whether it keeps today's access. */
export interface StoredConversationKind {
  readonly kind: ConversationKind;
  /** A backfilled or explicitly opted-in chat keeps its reach, folder and memory. */
  readonly legacy: boolean;
}

/** A thread's roster rows across every catalog Board. */
export interface BoardSeatFacts {
  /** It has a roster row, active or retired. */
  readonly rostered: boolean;
  /** It has an active roster row: a seat Turnless drives. */
  readonly active: boolean;
  /** Hired as a one-shot (ephemeral) worker. */
  readonly ephemeral: boolean;
}

export interface ConversationKindRecord extends StoredConversationKind {
  /** An active roster seat (a character, or an agent hired for one brief). */
  readonly seat: boolean;
}

// The server keeps the stored kinds here; the projection writes them as threads
// are made, and loads them all when it boots.
const stored = new Map<string, StoredConversationKind>();

/** Records the initial kind the first time a thread is seen. */
export function rememberConversationKind(threadId: string, record: StoredConversationKind): void {
  if (!stored.has(threadId)) stored.set(threadId, record);
}

/** Updates the in-memory kind after a roster write or startup reconciliation. */
export function settleConversationKind(threadId: string, record: StoredConversationKind): void {
  stored.set(threadId, record);
}

export function storedConversationKind(threadId: string): StoredConversationKind | undefined {
  return stored.get(threadId);
}

/** Tests only. */
export function forgetConversationKinds(): void {
  stored.clear();
}

/**
 * The kind from what is known about a thread: an agent.run thread, a one-shot
 * hire or a thread made as an agent is an agent; a roster seat or a thread made
 * as a character is a character; everything else is a chat. A chat put on a
 * roster becomes a character (roster.put), but an agent never does.
 */
export function kindOf(threadId: string, seat?: BoardSeatFacts): ConversationKind {
  const record = stored.get(threadId);
  if (isAgentRunThreadId(threadId) || record?.kind === "agent" || seat?.ephemeral === true)
    return "agent";
  if (seat?.rostered === true || record?.kind === "character") return "character";
  return "chat";
}

/** Live roster writes promote chats; startup also reconciles one-shot hires. */
export const settleRosterKind = Effect.fnUntraced(function* (
  sql: SqlClient,
  id: string,
  facts: BoardSeatFacts | undefined,
  previous?: ConversationKind,
) {
  if (!facts?.rostered) return;
  const kind = kindOf(id, facts);
  if (previous === kind || (previous === undefined && kind !== "character")) return;
  const [changed] = yield* sql<{ legacy: number }>`
    UPDATE conversation_kinds SET kind = ${kind}
    WHERE thread_id = ${id} AND kind = ${previous ?? "chat"} RETURNING legacy
  `;
  if (changed) settleConversationKind(id, { kind, legacy: changed.legacy === 1 });
});

const defaultRoot = (): string | undefined => process.env.TURNLESS_EXPERIMENT_ROOT;

function catalogDatabases(root: string): ReadonlyArray<string> | undefined {
  try {
    const catalog = JSON.parse(
      NodeFS.readFileSync(NodePath.join(root, "board-view.json"), "utf8"),
    ) as {
      readonly version?: unknown;
      readonly projects?: ReadonlyArray<{ readonly database?: unknown }>;
    };
    if (catalog.version !== "turnless.board-view.v2") return undefined;
    return [
      ...new Set(
        (catalog.projects ?? []).flatMap((project) =>
          typeof project.database === "string" ? [project.database] : [],
        ),
      ),
    ];
  } catch {
    return undefined;
  }
}

/** One thread's roster rows on every catalog Board. Read-only and synchronous. */
export function boardSeatFacts(root: string | undefined, threadId: string): BoardSeatFacts {
  const facts = { rostered: false, active: false, ephemeral: false };
  if (!isTurnlessBoardRoot(root)) return facts;
  for (const database of catalogDatabases(root) ?? []) {
    try {
      const store = openExistingBoardStore({ path: database, readOnly: true });
      try {
        const has = (table: string) =>
          store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(table) !== undefined;
        if (!has("turnless_agent_roster")) continue;
        const rows = store.db
          .prepare("SELECT lifecycle FROM turnless_agent_roster WHERE native_thread_id=?")
          .all(threadId) as Array<{ lifecycle: string }>;
        if (rows.length === 0) continue;
        facts.rostered = true;
        if (rows.some((row) => row.lifecycle === "active")) facts.active = true;
        if (
          has("turnless_ephemeral_workers") &&
          store.db
            .prepare("SELECT 1 FROM turnless_ephemeral_workers WHERE native_thread_id=?")
            .get(threadId)
        )
          facts.ephemeral = true;
      } finally {
        store.close();
      }
    } catch {
      // Another Board may still list the thread.
    }
  }
  return facts;
}

/** Every rostered thread on every catalog Board, for the startup backfill. */
export function allBoardSeatFacts(root: string | undefined): ReadonlyMap<string, BoardSeatFacts> {
  const all = new Map<string, { rostered: boolean; active: boolean; ephemeral: boolean }>();
  if (!isTurnlessBoardRoot(root)) return all;
  for (const database of catalogDatabases(root) ?? []) {
    try {
      const store = openExistingBoardStore({ path: database, readOnly: true });
      try {
        const has = (table: string) =>
          store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(table) !== undefined;
        if (!has("turnless_agent_roster")) continue;
        for (const row of store.db
          .prepare("SELECT native_thread_id, lifecycle FROM turnless_agent_roster")
          .all() as Array<{ native_thread_id: string; lifecycle: string }>) {
          const facts = all.get(row.native_thread_id) ?? {
            rostered: true,
            active: false,
            ephemeral: false,
          };
          if (row.lifecycle === "active") facts.active = true;
          all.set(row.native_thread_id, facts);
        }
        if (has("turnless_ephemeral_workers"))
          for (const row of store.db
            .prepare("SELECT native_thread_id FROM turnless_ephemeral_workers")
            .all() as Array<{ native_thread_id: string }>) {
            const facts = all.get(row.native_thread_id);
            if (facts) facts.ephemeral = true;
          }
      } finally {
        store.close();
      }
    } catch {
      // An unreadable Board settles nothing.
    }
  }
  return all;
}

/**
 * The kind and access of a conversation. A thread with nothing stored (made
 * before kinds and not yet backfilled) is a legacy conversation, so it keeps
 * today's behaviour.
 */
export function conversationKindRecord(
  threadId: string,
  root: string | undefined = defaultRoot(),
): ConversationKindRecord {
  const seat = boardSeatFacts(root, threadId);
  return {
    kind: kindOf(threadId, seat),
    legacy: stored.get(threadId)?.legacy ?? true,
    seat: seat.active,
  };
}

/** The one function every rule reads: chat, agent or character. */
export function conversationKind(
  threadId: string,
  root: string | undefined = defaultRoot(),
): ConversationKind {
  return conversationKindRecord(threadId, root).kind;
}

/**
 * A chat made after kinds landed without legacy access: it starts from the
 * home folder, loads no memory and reaches nothing of the company's. Only such a
 * stored chat ever reads the Board here, to see whether it was since put on a
 * roster (and so became a character).
 */
export function isNewChat(threadId: string, root: string | undefined = defaultRoot()): boolean {
  const record = stored.get(threadId);
  if (record === undefined || record.kind !== "chat" || record.legacy) return false;
  return conversationKind(threadId, root) === "chat";
}

/** Whether a new chat may start an agent: the one switch. */
export const chatMayStartAgent = (threadId: string, root?: string): boolean =>
  CHAT_CAN_START_AGENT || !isNewChat(threadId, root);

/** A new chat's working folder: root, the user's home. */
export const chatHomeFolder = (): string => NodeOS.homedir();

/** Shells a person sees carry their stored kind. */
export function withConversationKind<T extends { readonly id: string }>(
  thread: T,
): T & { readonly kind: ConversationKind } {
  return { ...thread, kind: kindOf(thread.id) };
}

export const withConversationKinds = <
  T extends { readonly threads: ReadonlyArray<{ readonly id: string }> },
>(
  snapshot: T,
): T => ({ ...snapshot, threads: snapshot.threads.map(withConversationKind) });
