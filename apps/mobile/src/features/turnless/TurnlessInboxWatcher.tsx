import { useNavigation } from "@react-navigation/native";
import { TURNLESS_PUSH_DATA, type EnvironmentId as EnvironmentIdType } from "@t3tools/contracts";
import * as Notifications from "expo-notifications";
import { useEffect } from "react";
import { Platform } from "react-native";

import { inboxItemKey, openTodos } from "./model";
import { isPushActive, useTurnlessPushRegistration } from "./pushRegistration";
import { useTurnlessEnvironmentIds, useTurnlessHuman } from "./useTurnlessHuman";

/**
 * Keeps the app icon badge at the user's To-do count and registers this phone for push with
 * each paired Mac ("needs you" and "done" arrive even when the app is closed). Until a
 * Mac accepts the registration, a new item posts a local notification while the app runs.
 */
const counts = new Map<string, number>();
const seen = new Map<string, Set<string>>();

let handlerInstalled = false;
function installHandler() {
  if (handlerInstalled || Platform.OS !== "ios") return;
  handlerInstalled = true;
  Notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      const turnless = typeof notification.request.content.data?.[TURNLESS_PUSH_DATA.environmentId] === "string";
      return {
        shouldShowBanner: turnless,
        shouldShowList: turnless,
        shouldPlaySound: false,
        shouldSetBadge: turnless,
      };
    },
  });
  void Notifications.getPermissionsAsync()
    .then((existing) =>
      existing.granted || !existing.canAskAgain
        ? existing
        : Notifications.requestPermissionsAsync({
            ios: { allowAlert: true, allowBadge: true, allowSound: true },
          }),
    )
    .catch(() => undefined);
}

function updateBadge() {
  if (Platform.OS !== "ios") return;
  let total = 0;
  for (const count of counts.values()) total += count;
  void Notifications.setBadgeCountAsync(total).catch(() => undefined);
}

function EnvironmentInboxWatcher(props: { readonly environmentId: EnvironmentIdType }) {
  const { snapshot } = useTurnlessHuman(props.environmentId);
  useTurnlessPushRegistration(props.environmentId);
  useEffect(() => {
    if (snapshot?.status !== "ready") return;
    const items = openTodos(snapshot);
    counts.set(props.environmentId, items.length);
    updateBadge();
    const keys = new Set(items.map(inboxItemKey));
    const previous = seen.get(props.environmentId);
    seen.set(props.environmentId, keys);
    // The first read after launch is the baseline: the badge already shows it.
    // The Mac pushes for this environment, so a local alert would arrive twice.
    if (!previous || Platform.OS !== "ios" || isPushActive(props.environmentId)) return;
    for (const item of items) {
      if (previous.has(inboxItemKey(item))) continue;
      const kind =
        item.kind === "problem"
          ? "Problem"
          : item.todo?.kind === "action"
            ? "Action needed"
            : "Decision needed";
      void Notifications.scheduleNotificationAsync({
        content: {
          title: item.title,
          body: `${kind} · from ${item.askedBy}`,
          data: { [TURNLESS_PUSH_DATA.environmentId]: props.environmentId },
        },
        trigger: null,
      }).catch(() => undefined);
    }
  }, [props.environmentId, snapshot]);
  useEffect(
    () => () => {
      counts.delete(props.environmentId);
      seen.delete(props.environmentId);
      updateBadge();
    },
    [props.environmentId],
  );
  return null;
}

export function TurnlessInboxWatcher() {
  const environmentIds = useTurnlessEnvironmentIds();
  const navigation = useNavigation();
  const active = environmentIds.length > 0;

  useEffect(() => {
    if (active) installHandler();
  }, [active]);

  useEffect(() => {
    const open = (response: Notifications.NotificationResponse | null) => {
      const data = response?.notification.request.content.data;
      const environmentId = data?.[TURNLESS_PUSH_DATA.environmentId];
      const meetingId = data?.[TURNLESS_PUSH_DATA.meetingId];
      const projectId = data?.[TURNLESS_PUSH_DATA.meetingProjectId];
      if (typeof environmentId === "string" && typeof meetingId === "string" && typeof projectId === "string") {
        navigation.navigate("Home", { screen: "Company", params: { screen: "MeetingChat", params: { environmentId, projectId, meetingId, title: "Meeting" } } });
        return;
      }
      // The Inbox is the actionable home; the To-do list is read-only.
      if (typeof environmentId === "string" && environmentId.length > 0)
        navigation.navigate("Home", { screen: "Inbox" });
    };
    const subscription = Notifications.addNotificationResponseReceivedListener(open);
    return () => subscription.remove();
  }, [navigation]);

  return environmentIds.map((environmentId) => (
    <EnvironmentInboxWatcher key={environmentId} environmentId={environmentId} />
  ));
}
