// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { useCallback } from "react";
import { View } from "react-native";

import { lastChat, lastChatExists } from "./lastChat";
import { chatTabTarget } from "./turnlessShell";

type Navigate = { navigate: (name: string, params?: object) => void };

/** What the Chat button does: back to the chat last open, or the Chats tab when there is none. */
export function openChatTab(navigation: Navigate): void {
  const target = chatTabTarget(lastChat(), lastChatExists);
  if (target.kind === "chat")
    navigation.navigate("Thread", {
      environmentId: target.chat.environmentId,
      threadId: target.chat.threadId,
    });
  else
    navigation.navigate("Home", {
      screen: "Company",
      params: { screen: "CompanyHome", params: { tab: "chats" } },
    });
}

/**
 * The Chat tab has no screen of its own: pressing it opens the chat. This stand-in only runs when a
 * link names the tab itself.
 */
export function ChatTabScreen() {
  const navigation = useNavigation();
  useFocusEffect(useCallback(() => openChatTab(navigation as unknown as Navigate), [navigation]));
  return <View className="flex-1 bg-background" />;
}
