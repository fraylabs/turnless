import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useRef } from "react";

import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { isPinned, togglePin, type Bookmark } from "./bookmarks";

const NONE: ReadonlyArray<Bookmark> = [];

/** Pins kept on the phone, with one pin/unpin toggle. */
export function useBookmarks() {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const loaded = AsyncResult.isSuccess(preferencesResult);
  const bookmarks = (loaded ? preferencesResult.value.turnlessBookmarks : undefined) ?? NONE;
  // The ref advances before saving so quick presses toggle the latest list.
  const latest = useRef(bookmarks);
  latest.current = bookmarks;
  const toggle = useCallback(
    (bookmark: Bookmark) => {
      if (!loaded) return;
      const next = togglePin(latest.current, bookmark);
      latest.current = next;
      savePreferences({ turnlessBookmarks: next });
    },
    [loaded, savePreferences],
  );
  const pinned = useCallback((bookmark: Bookmark) => isPinned(bookmarks, bookmark), [bookmarks]);
  return { loaded, bookmarks, toggle, pinned } as const;
}
