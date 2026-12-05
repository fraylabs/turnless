// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/** Idempotent migration: retain tasks and parent links, remove the retired team feature. */
export function removeLegacyBoardTeams(store) {
  store.db.exec("DROP TABLE IF EXISTS turnless_teams");
  if (
    store.db
      .prepare("PRAGMA table_info(turnless_task_links)")
      .all()
      .some(({ name }) => name === "team_id")
  ) {
    store.db.exec("DELETE FROM turnless_task_links WHERE parent_id IS NULL");
    store.db.exec("ALTER TABLE turnless_task_links DROP COLUMN team_id");
  }
}
