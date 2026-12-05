// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
export const NOTES_MAX_BYTES: number;
export const NOTES_TRUNCATED: string;
export const NOTES_UNCHANGED: string;
export function notesBytes(text: string): number;
export function notesPath(root: string, agentId: string): string;
export function readNotes(root: string, agentId: string): string;
export function writeNotes(
  root: string,
  agentId: string,
  text: string,
): { bytes: number; limit: number };
export const NOTES_VERSIONS_KEPT: number;
export const NOTES_SCRATCHPAD_BYTES: number;
export const NOTES_KEEP_SMALL: string;
export function addNote(
  root: string,
  agentId: string,
  line: string,
  now?: Date,
): { added: string; bytes: number; limit: number };
export function removeNote(
  root: string,
  agentId: string,
  match: string,
): { removed: string; bytes: number; limit: number };
export function listNotesVersions(
  root: string,
  agentId: string,
): Array<{ version: string; replacedAt: string; bytes: number }>;
export function restoreNotes(
  root: string,
  agentId: string,
  version: string,
): { restored: string; bytes: number; limit: number };
export function withNotes(
  prompt: string,
  notes: string | null | undefined,
  options?: { unchanged?: boolean },
): string;
export function writePrivateFile(folder: string, file: string, text: string): void;
export function readPrivateFile(file: string, what: string): string;
