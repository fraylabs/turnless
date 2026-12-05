import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import {
  NOTES_VERSIONS_KEPT,
  listNotesVersions,
  readNotes,
  restoreNotes,
  writeNotes,
} from "../../../../turnless/modules/coordination/notes.mjs";

const root = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "notes-versions-"));

it("keeps replaced notes and restores one, keeping the current text too", () => {
  const dir = root();
  writeNotes(dir, "seat", "first");
  writeNotes(dir, "seat", "first");
  writeNotes(dir, "seat", "second");
  writeNotes(dir, "seat", "wiped");
  const versions = listNotesVersions(dir, "seat");
  expect(versions.map((v) => v.bytes)).toEqual([6, 5]);
  expect(versions[0]!.replacedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  const first = versions[1]!.version;
  expect(restoreNotes(dir, "seat", first)).toMatchObject({ restored: first, bytes: 5 });
  expect(readNotes(dir, "seat")).toBe("first");
  expect(listNotesVersions(dir, "seat")).toHaveLength(3);
  expect(() => restoreNotes(dir, "seat", "../seat")).toThrow(/No notes version/);
});

it(`keeps only the last ${NOTES_VERSIONS_KEPT} versions`, () => {
  const dir = root();
  for (let n = 0; n <= NOTES_VERSIONS_KEPT + 3; n += 1) writeNotes(dir, "seat", `v${n}`);
  const versions = listNotesVersions(dir, "seat");
  expect(versions).toHaveLength(NOTES_VERSIONS_KEPT);
  expect(restoreNotes(dir, "seat", versions[0]!.version).bytes).toBe(3);
  expect(readNotes(dir, "seat")).toBe(`v${NOTES_VERSIONS_KEPT + 2}`);
});
