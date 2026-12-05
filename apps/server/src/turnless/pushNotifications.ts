// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import {
  isDeliveredSecretNotice,
  isNeedsYouItem,
  TURNLESS_PUSH_DATA,
  type TurnlessHumanSnapshot,
} from "@t3tools/contracts";

/**
 * What the phone hears about, decided from consecutive human snapshots:
 * - "needs you": a new Needs you item (any question waiting on the user, as the desktop counts) appeared;
 * - "done": a task you were asked about has since finished.
 * Titles are short and carry no message text. The first read is a baseline: nothing
 * that was already waiting when the server started is announced again.
 */
export interface PushNotification {
  readonly kind: "needs-you" | "done" | "meeting-mention";
  readonly title: string;
  /** Stable per item, so a retried send replaces rather than duplicates on the phone. */
  readonly collapseId: string;
  /** Full local identifier used for retry tracking; never sent to the relay. */
  readonly trackingKey?: string;
  readonly data: Readonly<Record<string, string>>;
}

export interface NotifierState {
  /** Inbox items already announced (projectId + item id). */
  readonly inbox: ReadonlyArray<string>;
  /** Tasks you were asked about and that haven't finished yet (key → title). */
  readonly awaiting: Readonly<Record<string, string>>;
  readonly meetingMentions?: ReadonlyArray<string>;
}

/** Keeps the persisted state small however long the server runs. */
export const MAX_AWAITING = 500;
const TITLE_MAX = 80;

const key = (projectId: string, id: string) => `${projectId}\u0000${id}`;
const short = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > TITLE_MAX ? `${flat.slice(0, TITLE_MAX - 1)}…` : flat;
};

export function diffNotifications(
  previous: NotifierState | null,
  snapshot: TurnlessHumanSnapshot,
  environmentId: string,
): {
  readonly notifications: ReadonlyArray<PushNotification>;
  readonly state: NotifierState;
} | null {
  if (snapshot.status !== "ready") return null;
  const inboxKeys = snapshot.inbox.map((item) => key(item.projectId, item.id));
  const awaiting: Record<string, string> = { ...(previous?.awaiting ?? {}) };
  for (const item of snapshot.inbox)
    awaiting[key(item.projectId, item.taskId)] = isDeliveredSecretNotice(item.taskId)
      ? "A secret is waiting"
      : item.title;

  const notifications: PushNotification[] = [];
  if (previous !== null) {
    const announced = new Set(previous.inbox);
    for (const item of snapshot.inbox) {
      if (!isNeedsYouItem(item) || announced.has(key(item.projectId, item.id))) continue;
      notifications.push({
        kind: "needs-you",
        title: isDeliveredSecretNotice(item.taskId)
          ? "A secret is waiting"
          : item.kind === "problem"
            ? short(`Problem: ${item.title}`)
            : short(`${item.askedBy} needs you`),
        collapseId: `todo:${item.id}`.slice(0, 64),
        data: { [TURNLESS_PUSH_DATA.environmentId]: environmentId, [TURNLESS_PUSH_DATA.itemId]: item.id },
      });
    }
    for (const outcome of snapshot.outcomes) {
      const taskKey = key(outcome.projectId, outcome.taskId);
      if (!(taskKey in previous.awaiting) || isDeliveredSecretNotice(outcome.taskId)) continue;
      notifications.push({
        kind: "done",
        title: short(`Done: ${outcome.title}`),
        collapseId: `done:${outcome.taskId}`.slice(0, 64),
        data: {
          [TURNLESS_PUSH_DATA.environmentId]: environmentId,
          [TURNLESS_PUSH_DATA.doneTaskId]: outcome.taskId,
        },
      });
    }
  }
  for (const outcome of snapshot.outcomes) delete awaiting[key(outcome.projectId, outcome.taskId)];

  const entries = Object.entries(awaiting);
  return {
    notifications,
    state: {
      inbox: inboxKeys,
      awaiting: Object.fromEntries(entries.slice(Math.max(0, entries.length - MAX_AWAITING))),
      ...(previous?.meetingMentions ? {meetingMentions:previous.meetingMentions} : {}),
    },
  };
}

/** The first successful read is a baseline; only explicit mentions become push. */
export function diffMeetingNotifications(
  previous: NotifierState | null,
  mentions: ReadonlyArray<{id:string;meetingId:string;projectId:string;title:string;author:string}>,
  environmentId: string,
): {notifications:ReadonlyArray<PushNotification>; meetingMentions:ReadonlyArray<string>} {
  const limited = mentions.slice(0,1000);
  const seen = new Set(previous?.meetingMentions ?? []);
  const notifications = previous?.meetingMentions === undefined ? [] : limited.filter(item=>!seen.has(key(item.projectId,item.id))).map(item=>({
    kind:"meeting-mention" as const,
    trackingKey:key(item.projectId,item.id),
    title:short(`${item.author} mentioned you in ${item.title}`),
    collapseId:`meeting:${item.id}`.slice(0,64),
    data:{[TURNLESS_PUSH_DATA.environmentId]:environmentId,[TURNLESS_PUSH_DATA.meetingId]:item.meetingId,[TURNLESS_PUSH_DATA.meetingProjectId]:item.projectId},
  }));
  return {notifications,meetingMentions:[...new Set([...limited.map(item=>key(item.projectId,item.id)), ...seen])].slice(0,1000)};
}

/** Only advance a pending mention once its push has been accepted. */
export function meetingNotificationCheckpoint(
  state: NotifierState,
  meeting: ReturnType<typeof diffMeetingNotifications> | null,
  delivered: boolean,
): NotifierState {
  return meeting && (meeting.notifications.length === 0 || delivered)
    ? {...state,meetingMentions:meeting.meetingMentions}
    : state;
}

export function sameNotifierState(a: NotifierState | null | undefined, b: NotifierState): boolean {
  if (!a) return false;
  const sameList = (left: readonly string[], right: readonly string[]) =>
    left.length === right.length && left.every((value, index) => value === right[index]);
  const aKeys = Object.keys(a.awaiting);
  const bKeys = Object.keys(b.awaiting);
  return sameList(a.inbox, b.inbox) && sameList(a.meetingMentions ?? [], b.meetingMentions ?? []) &&
    (a.meetingMentions === undefined) === (b.meetingMentions === undefined) &&
    aKeys.length === bKeys.length && aKeys.every((key) => a.awaiting[key] === b.awaiting[key]);
}

/** An accepted phone is enough; repeated total failure stops after three tries. */
export function meetingPushAttempt(attempts: number, accepted: boolean, allUnregistered: boolean) {
  const next = attempts + 1;
  return { attempts: next, complete: accepted || allUnregistered || next >= 3 };
}

/** The phone's app-icon badge: the same Needs you count the desktop shows. */
export const needsYouCount = (snapshot: Extract<TurnlessHumanSnapshot, { status: "ready" }>): number =>
  snapshot.inbox.filter(isNeedsYouItem).length;
