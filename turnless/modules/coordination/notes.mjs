// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Durable notes: one private Markdown file per agent under the Turnless data
// root. Chat context fades over a long conversation; an agent's notes are what
// it chose to remember. Every delivered task starts with them, or with a line
// saying the conversation already holds them unchanged.
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export const NOTES_MAX_BYTES = 16 * 1024;
export const NOTES_TRUNCATED =
  "[Notes truncated here; read them in full with notes.read and shorten them with notes.write.]";
/** Said instead of notes the conversation already saw in full and that haven't changed. */
export const NOTES_UNCHANGED =
  "Your notes haven't changed since this conversation last saw them; notes.read shows them again.";

export const notesBytes = (text) => Buffer.byteLength(text, "utf8");
const bytes = notesBytes;

function requireRoot(root) {
  if (typeof root !== "string" || !root.startsWith("/"))
    throw Error("Notes need the Turnless data root; none is configured");
}

function requireAgent(agentId) {
  if (typeof agentId !== "string" || agentId.length === 0 || agentId.length > 500)
    throw Error("Notes need an agent ID");
}

/** The agent's notes file; the ID is encoded so it can never leave the notes folder. */
export function notesPath(root, agentId) {
  requireRoot(root);
  requireAgent(agentId);
  return join(root, "notes", `${encodeURIComponent(agentId).replaceAll(".", "%2E")}.md`);
}

/** The agent's notes, or "" when it has none. */
export function readNotes(root, agentId) {
  return readPrivateFile(notesPath(root, agentId), "Notes");
}

/** How many replaced versions of each agent's notes are kept. */
export const NOTES_VERSIONS_KEPT = 10;
const VERSION = /^\d{13}(?:-\d{1,3})?$/;

function historyFolder(root, agentId) {
  notesPath(root, agentId);
  return join(root, "notes", "history", encodeURIComponent(agentId).replaceAll(".", "%2E"));
}

/** Replaces the agent's notes, keeping the old text as a version. Empty text clears them. */
export function writeNotes(root, agentId, text) {
  if (typeof text !== "string") throw Error("Notes must be text");
  const size = bytes(text);
  if (size > NOTES_MAX_BYTES)
    throw Error(
      `Notes are ${size} bytes; the limit is ${NOTES_MAX_BYTES} bytes (16 KB). Shorten them to what matters most and write again`,
    );
  const previous = readNotes(root, agentId);
  if (previous && previous !== text) {
    const folder = historyFolder(root, agentId);
    mkdirSync(join(root, "notes"), { recursive: true, mode: 0o700 });
    mkdirSync(join(root, "notes", "history"), { recursive: true, mode: 0o700 });
    let version = String(Date.now());
    for (let n = 1; existing(folder).includes(version); n += 1)
      version = `${version.slice(0, 13)}-${n}`;
    writePrivateFile(folder, join(folder, `${version}.md`), previous);
    for (const old of existing(folder).slice(NOTES_VERSIONS_KEPT))
      rmSync(join(folder, `${old}.md`), { force: true });
  }
  writePrivateFile(join(root, "notes"), notesPath(root, agentId), text);
  return { bytes: size, limit: NOTES_MAX_BYTES };
}

/** Past this size, saving notes suggests moving lasting facts elsewhere. */
export const NOTES_SCRATCHPAD_BYTES = 4 * 1024;
export const NOTES_KEEP_SMALL =
  "Notes are a scratchpad: keep them small. Move lasting facts into decision.record, or into a task's result when you close it.";

const oneLine = (value) => String(value).replace(/\s+/g, " ").trim();

/** Appends `- YYYY-MM-DD <line>` (today, UTC) to the agent's notes. */
export function addNote(root, agentId, line, now = new Date()) {
  const text = typeof line === "string" ? oneLine(line) : "";
  if (!text) throw Error("Notes need a line to add");
  const previous = readNotes(root, agentId).replace(/\s+$/, "");
  const entry = `- ${now.toISOString().slice(0, 10)} ${text}`;
  return {
    added: entry,
    ...writeNotes(root, agentId, previous ? `${previous}\n${entry}\n` : `${entry}\n`),
  };
}

/** Drops the one line of the agent's notes that contains `match`; the old text is kept as a version. */
export function removeNote(root, agentId, match) {
  const needle = typeof match === "string" ? match.trim() : "";
  if (!needle) throw Error("Notes need text to match the line to remove");
  const lines = readNotes(root, agentId).split("\n");
  const hits = lines.flatMap((line, index) => (line.includes(needle) ? [index] : []));
  if (hits.length !== 1)
    throw Error(
      hits.length
        ? `No single line matches: ${hits.length} lines contain that text. Give more of the line`
        : "No line in your notes contains that text; notes.read shows them",
    );
  const removed = lines[hits[0]];
  lines.splice(hits[0], 1);
  return { removed, ...writeNotes(root, agentId, lines.join("\n")) };
}

/** Version names in the history folder, newest first. */
function existing(folder) {
  let names;
  try {
    names = readdirSync(folder);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const order = (v) => [Number(v.slice(0, 13)), Number(v.split("-")[1] ?? 0)];
  return names
    .filter((name) => name.endsWith(".md") && VERSION.test(name.slice(0, -3)))
    .map((name) => name.slice(0, -3))
    .sort((a, b) => order(b)[0] - order(a)[0] || order(b)[1] - order(a)[1]);
}

/** The agent's earlier notes, newest first: when each was replaced and its size. */
export function listNotesVersions(root, agentId) {
  const folder = historyFolder(root, agentId);
  return existing(folder).map((version) => ({
    version,
    replacedAt: new Date(Number(version.slice(0, 13))).toISOString(),
    bytes: bytes(readPrivateFile(join(folder, `${version}.md`), "Notes version")),
  }));
}

/** Puts an earlier version back as the agent's notes; the current text becomes a version. */
export function restoreNotes(root, agentId, version) {
  const folder = historyFolder(root, agentId);
  if (typeof version !== "string" || !VERSION.test(version) || !existing(folder).includes(version))
    throw Error(`No notes version ${String(version)}; notes.history lists the kept versions`);
  const text = readPrivateFile(join(folder, `${version}.md`), "Notes version");
  return { restored: version, ...writeNotes(root, agentId, text) };
}

/**
 * Replaces `file` (inside the private `folder`) with `text`. Write-then-rename:
 * a crash leaves either the old contents or the new ones.
 */
export function writePrivateFile(folder, file, text) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, file);
}

/** A private regular file's text, or "" when it does not exist. */
export function readPrivateFile(file, what) {
  let info;
  try {
    info = lstatSync(file);
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
  if (!info.isFile()) throw Error(`${what} file is not a regular file`);
  return readFileSync(file, "utf8");
}

/**
 * The delivered message with the agent's notes in front, unchanged otherwise, or
 * NOTES_UNCHANGED when the conversation already holds them. Notes larger than the
 * limit (edited outside Turnless) are cut with a marker.
 */
export function withNotes(prompt, notes, { unchanged = false } = {}) {
  const text = typeof notes === "string" ? notes.trim() : "";
  if (!text) return prompt;
  if (unchanged) return `${NOTES_UNCHANGED}\n\n---\n\n${prompt}`;
  let shown = text;
  if (bytes(shown) > NOTES_MAX_BYTES) {
    shown = Buffer.from(shown, "utf8").subarray(0, NOTES_MAX_BYTES).toString("utf8");
    // A cut multi-byte character decodes as U+FFFD; drop it.
    shown = `${shown.replace(/�+$/, "").trimEnd()}\n${NOTES_TRUNCATED}`;
  }
  return `Your notes (what you chose to remember; update them with notes.write):\n\n${shown}\n\n---\n\n${prompt}`;
}
