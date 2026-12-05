// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installWorkSchema } from "../modules/coordination/work-schema.mjs";
import { bindTaskMembers, setTaskProjectEnabled } from "../modules/coordination/tasks.mjs";
import { createSchedule } from "../modules/coordination/schedules.mjs";
import { recoverOwnedProjectDuties } from "../modules/coordination/delivery-status.mjs";

for (const [active, disabled] of [[true, false], [false, false], [true, true]])
  test(`owned duties respect membership and agents-off: ${active}/${disabled}`, async (t) => {
    const previous = process.env.TURNLESS_AGENTS_OFF;
    if (disabled) process.env.TURNLESS_AGENTS_OFF = "1";
    else delete process.env.TURNLESS_AGENTS_OFF;
    t.after(() => { if (previous === undefined) delete process.env.TURNLESS_AGENTS_OFF; else process.env.TURNLESS_AGENTS_OFF = previous; });
    const root = realpathSync(mkdtempSync(join(tmpdir(), "owned-duties-")));
    const store = new BoardStore({ path: join(root, "board.sqlite") });
    t.after(() => {
      store.close();
      rmSync(root, { recursive: true });
    });
    store.now = () => "2026-09-18T00:00:00.000Z";
    store.register([{ id: "owner", title: "Owner" }]);
    installWorkSchema(store);
    setTaskProjectEnabled(store, "p", true);
    bindTaskMembers(store, "p", [{ actor: "owner", nativeThreadId: "native-owner" }]);
    createSchedule(
      store,
      { actor: "owner", projectId: "p", memberIds: ["owner"] },
      {
        id: "schedule",
        key: "create",
        owner: "owner",
        title: "Report",
        body: "Authorized report",
        timezone: "UTC",
        at: "2026-09-18T01:00:00.000Z",
      },
    );
    store.now = () => "2026-09-18T02:00:00.000Z";
    const client = {
      shell: async () => ({
        snapshotSequence: 1,
        projects: [{ id: "p" }],
        threads: [{ id: "native-owner", projectId: "p", archivedAt: active ? null : "2026-09-18" }],
      }),
    };
    await recoverOwnedProjectDuties({ store, projectId: "p", client });
    await recoverOwnedProjectDuties({ store, projectId: "p", client });
    assert.equal(store.db.prepare("SELECT count(*) n FROM turnless_tasks").get().n, active && !disabled ? 1 : 0);
    assert.equal(store.db.prepare("SELECT count(*) n FROM jobs").get().n, 0);
  });
