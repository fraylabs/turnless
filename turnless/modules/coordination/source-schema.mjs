// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Binds task and message history to its project.
export function installCoordinationSource(store) {
  store.tx(() => {
    store.db.exec(`CREATE TABLE IF NOT EXISTS turnless_coordination_messages (
        message_id TEXT PRIMARY KEY REFERENCES messages(id), revision INTEGER NOT NULL,
        project_id TEXT NOT NULL, eligible INTEGER NOT NULL CHECK(eligible IN (0,1)));`);
  });
}
