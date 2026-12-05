// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { NavigationState } from "@react-navigation/native";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect } from "react";

import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { useThreadShells } from "../../state/entities";
import { sanitizeLastChat, type LastChat } from "./turnlessShell";

let remembered: LastChat | null = null;
let threadKeys: ReadonlySet<string> = new Set();
const keyOf = (chat: LastChat) => `${chat.environmentId}\u0000${chat.threadId}`;

/** The chat the bottom bar's Chat button returns to, read by the tab's press handler. */
export const lastChat = (): LastChat | null => remembered;

/** True while the chat is still in the thread list (not archived or deleted). */
export const lastChatExists = (chat: LastChat): boolean => threadKeys.has(keyOf(chat));

/** The topmost open chat in the root stack's state, if any. */
function openChatFromState(state: NavigationState): LastChat | null {
  for (let index = state.routes.length - 1; index >= 0; index--) {
    const route = state.routes[index];
    if (route?.name === "Thread") return sanitizeLastChat(route.params);
  }
  return null;
}

/**
 * Keeps the last open chat: seeded from the saved copy at launch, updated whenever a chat is the
 * open screen, and saved so Chat still works after a restart. Renders nothing.
 */
export function TurnlessChatTracker(props: { readonly state: NavigationState }) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomSet(updateMobilePreferencesAtom);
  const threads = useThreadShells();
  const loaded = AsyncResult.isSuccess(preferences);
  const saved = loaded ? (preferences.value.turnlessLastChat ?? null) : null;

  useEffect(() => {
    threadKeys = new Set(
      threads
        .filter((thread) => thread.archivedAt === null)
        .map((thread) => keyOf({ environmentId: thread.environmentId, threadId: thread.id })),
    );
  }, [threads]);

  useEffect(() => {
    if (remembered === null && saved !== null) remembered = saved;
  }, [saved]);

  const open = openChatFromState(props.state);
  const openKey = open ? keyOf(open) : null;
  useEffect(() => {
    if (!open || !loaded) return;
    remembered = open;
    if (!saved || keyOf(saved) !== keyOf(open)) save({ turnlessLastChat: open });
    // `open` is covered by openKey; saving again on every state change would loop.
  }, [openKey, loaded]);
  return null;
}
