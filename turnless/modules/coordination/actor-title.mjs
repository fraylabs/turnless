// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/** Live Board title for the user, or a seat's saved name when reading its history. */
export function actorTitle(store, actor, { storedName, profileName } = {}) {
  const human = actor === "human:desktop" || actor === "human";
  if (human && profileName !== undefined) return profileName;
  if (!human && storedName !== undefined) return storedName;
  const title = store.db
    .prepare("SELECT title FROM recipients WHERE id=?")
    .get(human ? "human:desktop" : actor)?.title;
  return title ?? (human ? "Human" : actor);
}
