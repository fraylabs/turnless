import { THEME_HALVES_STORAGE_KEY } from "../../themePalette";

// Native theme selection is also the durable first-use marker. Do not use
// environment generations: reconnecting to another server must not reset a mix.
export function canSeedFirstUseTheme(storage: Pick<Storage, "getItem">): boolean {
  try {
    return (
      storage.getItem("t3code:theme") === null && storage.getItem(THEME_HALVES_STORAGE_KEY) === null
    );
  } catch {
    // An unreadable preference is not evidence that the user has no choice.
    return false;
  }
}
