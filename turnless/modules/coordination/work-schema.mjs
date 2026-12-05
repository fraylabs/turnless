// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { installCoordinationSource } from "./source-schema.mjs";
import { installDecisionSchema } from "./records.mjs";
import { installTaskSchema } from "./tasks.mjs";
import { installScheduleSchema } from "./schedules.mjs";
import { installRosterSchema } from "./roster.mjs";
import { installMeetingSchema } from "./meetings.mjs";

// Creates a Board's tables when missing; never backfills or activates a project.
export function installWorkSchema(store) {
  store.tx(() => {
    installCoordinationSource(store);
    // Boards that already record decisions get the role rename on open; fresh Boards
    // create the table on first use.
    if (
      store.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_decisions'")
        .get()
    )
      installDecisionSchema(store);
    installTaskSchema(store);
    installScheduleSchema(store);
    installRosterSchema(store);
    installMeetingSchema(store);
  });
}
