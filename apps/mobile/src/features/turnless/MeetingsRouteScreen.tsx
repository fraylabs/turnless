import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  EnvironmentId,
  type TurnlessMeetingListResult,
  type TurnlessMeetingTranscriptResult,
} from "@t3tools/contracts";
import { lineMetadata, startsRun, transcriptLines } from "@t3tools/client-runtime/meeting-lines";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  View,
} from "react-native";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ControlPillMenu } from "../../components/ControlPill";
import { EmptyState } from "../../components/EmptyState";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useAtomCommand } from "../../state/use-atom-command";
import { uuidv4 } from "../../lib/uuid";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { CompanyDirectoryContent, CompanyDirectoryNotice } from "./CompanyDirectoryNotice";
import { companyProjectIds } from "./turnlessShell";
import { useTurnlessCompany } from "./useTurnlessCompany";
import { turnlessHumanEnvironment, useTurnlessHuman } from "./useTurnlessHuman";

type ReadyList = Extract<TurnlessMeetingListResult, { status: "ready" }>;
type Meeting = ReadyList["meetings"][number];
type RoomView = Extract<TurnlessMeetingTranscriptResult, { status: "ready" }>;

function listTime(iso: string) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function MeetingsRouteScreen({ route }: StaticScreenProps<{ environmentId: string }>) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const company = useTurnlessCompany(environmentId);
  const { current } = company;
  const projectIds = companyProjectIds(current);
  return (
    <CompanyDirectoryContent company={company}>
      <CompanyMeetings
        key={JSON.stringify([environmentId, current?.id])}
        environmentId={environmentId}
        projectIds={projectIds}
      />
    </CompanyDirectoryContent>
  );
}

function CompanyMeetings({
  environmentId,
  projectIds,
}: {
  environmentId: EnvironmentId;
  projectIds: ReadonlyArray<string>;
}) {
  const navigation = useNavigation();
  const {
    snapshot,
    error: snapshotError,
    refresh: refreshSnapshot,
  } = useTurnlessHuman(environmentId);
  const snapshotReady = snapshot?.status === "ready";
  const unavailable = snapshot?.status === "unavailable" ? snapshot.reason : snapshotError;
  const read = useAtomCommand(turnlessHumanEnvironment.meetingList, { reportFailure: false });
  const mutate = useAtomCommand(turnlessHumanEnvironment.meetingMutate, { reportFailure: false });
  const [lists, setLists] = useState<Array<{ projectId: string; result: ReadyList }>>([]);
  const [loaded, setLoaded] = useState<{ projectKey: string; error: string }>();
  const [startError, setStartError] = useState("");
  const [startOpen, setStartOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [projectId, setProjectId] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const attempt = useRef<{ signature: string; id: string } | null>(null);
  const startScope = useRef<{ projectId: string } | null>(null);
  const refreshMeetings = useRef<(() => Promise<void>) | null>(null);

  const projects =
    snapshot?.status === "ready"
      ? snapshot.projects.filter((project) => projectIds.includes(project.projectId))
      : [];
  if (
    projectId &&
    (!projectIds.includes(projectId) ||
      (snapshotReady && !projects.some((project) => project.projectId === projectId)))
  ) {
    setProjectId("");
    setMembers([]);
    setStartError("");
    setBusy(false);
  }
  useLayoutEffect(() => {
    startScope.current = { projectId };
    return () => {
      startScope.current = null;
      attempt.current = null;
    };
  }, [projectId]);
  const projectKey = JSON.stringify(projects.map((p) => p.projectId));
  useLayoutEffect(() => {
    if (!snapshotReady) return;
    const ids = JSON.parse(projectKey) as string[];
    let live = true;
    let started = 0;
    let applied = 0;
    const load = async () => {
      const request = ++started;
      const results = await Promise.all(
        ids.map((projectId) => read({ environmentId, input: { projectId } })),
      );
      if (!live || request < applied) return;
      applied = request;
      if (results.some((result) => result._tag !== "Success" || result.value.status !== "ready")) {
        setLoaded({ projectKey, error: "Meetings may be out of date." });
        return;
      }
      setLists(
        results.flatMap((result, index) =>
          result._tag === "Success" && result.value.status === "ready"
            ? [{ projectId: ids[index]!, result: result.value }]
            : [],
        ),
      );
      setLoaded({ projectKey, error: "" });
    };
    refreshMeetings.current = load;
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => {
      live = false;
      refreshMeetings.current = null;
      clearInterval(timer);
    };
  }, [environmentId, projectKey, read, snapshotReady]);
  const scopedLists = lists.filter((list) =>
    projects.some((project) => project.projectId === list.projectId),
  );
  if (lists.some((list) => !projectIds.includes(list.projectId))) {
    setLists(lists.filter((list) => projectIds.includes(list.projectId)));
  }
  if (loaded && loaded.projectKey !== projectKey) setLoaded(undefined);
  const loading = !loaded;
  const error = loaded?.error ?? "";
  const rooms = scopedLists
    .flatMap((list) => list.result.meetings)
    .sort((a, b) =>
      a.state !== b.state
        ? a.state === "open"
          ? -1
          : 1
        : (b.closed_at ?? b.last?.created_at ?? b.started_at).localeCompare(
            a.closed_at ?? a.last?.created_at ?? a.started_at,
          ),
    );
  const selected = projectId
    ? scopedLists.find((list) => list.projectId === projectId)
    : scopedLists[0];
  const canStart = !!selected && !!title.trim() && members.length > 0 && !busy;
  const start = async () => {
    const scopeAtStart = startScope.current;
    if (!selected || !canStart || scopeAtStart?.projectId !== selected.projectId) return;
    const signature = JSON.stringify([selected.projectId, title, members]);
    if (attempt.current?.signature !== signature) attempt.current = { signature, id: uuidv4() };
    setBusy(true);
    setStartError("");
    const result = await mutate({
      environmentId,
      input: {
        action: "start",
        projectId: selected.projectId,
        mutationId: attempt.current.id,
        title,
        members,
      },
    });
    if (scopeAtStart !== startScope.current) return;
    setBusy(false);
    if (
      result._tag !== "Success" ||
      result.value.status !== "accepted" ||
      !result.value.meetingId
    ) {
      setStartError("Couldn't start that meeting. Try again.");
      return;
    }
    const id = result.value.meetingId;
    attempt.current = null;
    setStartOpen(false);
    setTitle("");
    setMembers([]);
    void refreshMeetings.current?.();
    navigation.navigate("MeetingChat", {
      environmentId,
      projectId: selected.projectId,
      meetingId: id,
      title,
    });
  };
  return (
    <>
      <NativeStackScreenOptions
        optionsVersion="meetings"
        options={{
          headerRight: snapshotReady
            ? () => (
                <Pressable onPress={() => setStartOpen(true)} accessibilityLabel="Start a meeting">
                  <Text className="text-2xl text-foreground">+</Text>
                </Pressable>
              )
            : undefined,
        }}
      />
      <ScrollView contentInsetAdjustmentBehavior="automatic" className="flex-1">
        {!snapshotReady && unavailable ? (
          <CompanyDirectoryNotice
            loading={false}
            error={unavailable}
            refresh={refreshSnapshot}
            retryLabel="Retry loading meetings"
          />
        ) : null}
        {snapshotReady && error ? (
          <Text className="px-4 py-2 text-danger-foreground" accessibilityRole="alert">
            {error}
          </Text>
        ) : null}
        {(snapshotReady ? loading : !unavailable) ? (
          <ActivityIndicator accessibilityLabel="Loading meetings" className="p-6" />
        ) : null}
        {snapshotReady && !loading && !rooms.length && !error ? (
          <EmptyState
            title="No meetings yet"
            detail="Start one when a question needs a few people at once."
          />
        ) : null}
        {snapshotReady &&
          (["open", "closed"] as const).map((state) => {
            const group = rooms.filter((room) => room.state === state);
            return group.length ? (
              <View key={state} className="mt-4">
                <Text className="px-5 pb-2 text-xs font-t3-bold text-foreground-muted">
                  {state.toUpperCase()}
                </Text>
                <View className="mx-4 overflow-hidden rounded-[20px] border border-border bg-card">
                  {group.map((room: Meeting) => (
                    <Pressable
                      key={room.id}
                      className="border-b border-border px-4 py-3"
                      onPress={() =>
                        navigation.navigate("MeetingChat", {
                          environmentId,
                          projectId: room.project_id,
                          meetingId: room.id,
                          title: room.title,
                        })
                      }
                    >
                      <View className="flex-row items-center gap-2">
                        <View
                          className={`h-2 w-2 rounded-full ${room.unread ? "bg-primary" : ""}`}
                        />
                        <Text
                          className={`flex-1 text-base text-foreground ${room.unread ? "font-t3-bold" : ""}`}
                          numberOfLines={1}
                        >
                          {room.title}
                        </Text>
                        <Text className="text-xs text-foreground-muted">
                          {listTime(room.closed_at ?? room.last?.created_at ?? room.started_at)}
                        </Text>
                      </View>
                      <Text className="ml-4 text-sm text-foreground-muted" numberOfLines={1}>
                        {state === "closed"
                          ? `Closed · ${room.decisionCount ? `${room.decisionCount} decision${room.decisionCount === 1 ? "" : "s"}` : "no decision"}`
                          : room.last
                            ? `${room.last.author === "human:desktop" ? "You" : room.last.author_name}: ${room.last.body}`
                            : ""}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            ) : null;
          })}
      </ScrollView>
      <Modal
        visible={startOpen}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setStartOpen(false)}
      >
        <View className="flex-1 bg-background px-4 pt-6">
          <View className="flex-row items-center justify-between">
            <Pressable onPress={() => setStartOpen(false)}>
              <Text>Cancel</Text>
            </Pressable>
            <Text className="font-t3-bold text-lg">New meeting</Text>
            <Pressable disabled={!canStart} onPress={() => void start()}>
              <Text className="font-t3-bold text-primary">Start</Text>
            </Pressable>
          </View>
          <Text className="mt-6 text-xs text-foreground-muted">TITLE</Text>
          <TextInput
            value={title}
            onChangeText={setTitle}
            placeholder="What's this about?"
            maxLength={200}
            className="mt-2 rounded-xl border border-border px-3 py-2 text-foreground"
          />
          {scopedLists.length > 1 && (
            <View className="mt-4 flex-row flex-wrap gap-2">
              {scopedLists.map((list) => (
                <Pressable
                  key={list.projectId}
                  disabled={busy}
                  onPress={() => {
                    if (list.projectId === selected?.projectId) return;
                    setProjectId(list.projectId);
                    setMembers([]);
                    setStartError("");
                  }}
                >
                  <Text className={selected?.projectId === list.projectId ? "font-t3-bold" : ""}>
                    {projects.find((p) => p.projectId === list.projectId)?.name ?? "Project"}
                  </Text>
                </Pressable>
              ))}
            </View>
          )}
          <Text className="mt-6 text-xs text-foreground-muted">
            WHO'S IN · {members.length + 1}
          </Text>
          {startError ? (
            <Text accessibilityRole="alert" className="mt-2 text-danger-foreground">
              {startError}
            </Text>
          ) : null}
          <ScrollView>
            <Text className="py-3 text-foreground">Human · Always in</Text>
            {selected?.result.options.map((option) => (
              <Pressable
                key={option.id}
                disabled={busy}
                className="flex-row justify-between border-t border-border py-3"
                onPress={() => {
                  setProjectId(selected.projectId);
                  setMembers((current) =>
                    current.includes(option.id)
                      ? current.filter((id) => id !== option.id)
                      : [...current, option.id],
                  );
                }}
              >
                <Text className="text-foreground">{option.title}</Text>
                <Text className="text-foreground-muted">
                  {members.includes(option.id) ? "✓" : (option.role ?? "")}
                </Text>
              </Pressable>
            ))}
            <Text className="mt-4 text-xs text-foreground-muted">
              Everyone in it sees each line as it lands.
            </Text>
          </ScrollView>
        </View>
      </Modal>
    </>
  );
}

export function MeetingChatRouteScreen({
  route,
}: StaticScreenProps<{
  environmentId: string;
  projectId: string;
  meetingId: string;
  title: string;
}>) {
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const { projectId, meetingId, title } = route.params;
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const read = useAtomCommand(turnlessHumanEnvironment.meetingTranscript, { reportFailure: false });
  const mutate = useAtomCommand(turnlessHumanEnvironment.meetingMutate, { reportFailure: false });
  const [view, setView] = useState<RoomView | null>(null);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const attempt = useRef<{ body: string; id: string } | null>(null);
  const readSequence = useRef(0);
  const reading = useRef(false);
  const scroll = useRef<ScrollView>(null);
  const atBottom = useRef(true);
  const [newLines, setNewLines] = useState(false);
  useEffect(() => {
    if (!keyboardVisible || !atBottom.current) return;
    const frame = requestAnimationFrame(() => scroll.current?.scrollToEnd({ animated: false }));
    return () => cancelAnimationFrame(frame);
  }, [keyboardVisible]);
  const load = useCallback(async () => {
    if (reading.current) return;
    reading.current = true;
    const sequence = ++readSequence.current;
    try {
      const result = await read({ environmentId, input: { projectId, meeting: meetingId } });
      if (sequence !== readSequence.current) return;
      if (result._tag === "Success" && result.value.status === "ready") {
        setView(result.value);
        setError("");
      } else setError("This meeting may be out of date.");
    } catch {
      if (sequence === readSequence.current) setError("This meeting may be out of date.");
    } finally {
      if (sequence === readSequence.current) reading.current = false;
    }
  }, [environmentId, projectId, meetingId, read]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 3000);
    return () => {
      clearInterval(timer);
      readSequence.current++;
      reading.current = false;
    };
  }, [load]);
  const action = async (
    input:
      | { action: "say"; body: string; mutationId: string }
      | { action: "decision"; line: string; mutationId: string }
      | { action: "close"; mutationId: string },
  ) => {
    if (busy) return false;
    setBusy(true);
    setActionError("");
    const result = await mutate({
      environmentId,
      input: { ...input, projectId, meeting: meetingId },
    });
    setBusy(false);
    if (result._tag !== "Success" || result.value.status !== "accepted") {
      setActionError("Couldn't complete that action. Try again.");
      return false;
    }
    await load();
    return true;
  };
  const send = async () => {
    if (!body.trim() || busy) return;
    const sentBody = body;
    if (attempt.current?.body !== body) attempt.current = { body, id: uuidv4() };
    if (await action({ action: "say", body, mutationId: attempt.current.id })) {
      setBody((current) => (current === sentBody ? "" : current));
      attempt.current = null;
    }
  };
  const ordered = transcriptLines(view?.lines ?? []);
  const names = new Map(view?.members.map((m) => [m.actor, m.display_name]) ?? []);
  const decisions = new Map(view?.decisions.map((d) => [d.line_id, d.decision_id]) ?? []);
  const closed = view?.meeting.state === "closed";
  return (
    <>
      <NativeStackScreenOptions
        optionsVersion={`${meetingId}:${closed}`}
        options={{
          title: view?.meeting.title ?? title,
          headerBackVisible: true,
          headerRight: () =>
            view ? (
              <ControlPillMenu
                actions={[
                  { id: "members", title: "Who's in" },
                  ...(!closed
                    ? [{ id: "close", title: "Close meeting", attributes: { destructive: true } }]
                    : []),
                ]}
                onPressAction={({ nativeEvent }) => {
                  if (nativeEvent.event === "members")
                    Alert.alert("Who's in", view.members.map((m) => m.display_name).join(", "));
                  else if (nativeEvent.event === "close")
                    void action({ action: "close", mutationId: uuidv4() });
                }}
              >
                <Text className="text-foreground">···</Text>
              </ControlPillMenu>
            ) : null,
        }}
      />
      {error ? <Text className="px-4 py-2 text-danger-foreground">{error}</Text> : null}
      {actionError ? <Text className="px-4 py-2 text-danger-foreground">{actionError}</Text> : null}
      {!view ? (
        <ActivityIndicator className="p-6" />
      ) : (
        <KeyboardAvoidingView behavior="padding" automaticOffset style={{ flex: 1 }}>
          <ScrollView
            ref={scroll}
            className="flex-1"
            onLayout={() => {
              if (keyboardVisible && atBottom.current)
                scroll.current?.scrollToEnd({ animated: false });
            }}
            contentContainerStyle={{ padding: 16, gap: 12 }}
            onScroll={(e) => {
              const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
              atBottom.current =
                contentSize.height - contentOffset.y - layoutMeasurement.height < 80;
              if (atBottom.current) setNewLines(false);
            }}
            scrollEventThrottle={100}
            onContentSizeChange={() => {
              if (atBottom.current) scroll.current?.scrollToEnd({ animated: false });
              else setNewLines(true);
            }}
          >
            <Text className="text-xs text-foreground-muted">
              {view.members.map((m) => m.display_name).join(", ")} · started by{" "}
              {names.get(view.meeting.started_by) ?? "Unknown"}, {listTime(view.meeting.started_at)}
            </Text>
            {view.decisions.map((d) => (
              <Text key={d.decision_id} className="text-foreground">
                <Text className="text-emerald-600">{d.decision_id}</Text>{" "}
                {view.lines.find((l) => l.message_id === d.line_id)?.body}
              </Text>
            ))}
            {ordered.map((line, index) => {
              const system = lineMetadata(line).system;
              const previous = ordered[index - 1];
              const newDay =
                !previous ||
                new Date(line.created_at).toDateString() !==
                  new Date(previous.created_at).toDateString();
              const run = newDay || startsRun(line, previous);
              const decision = decisions.get(line.message_id);
              const content = (
                <View className="py-1">
                  {newDay && (
                    <Text className="my-2 text-center text-xs text-foreground-muted">
                      {new Date(line.created_at).toLocaleDateString(undefined, {
                        month: "short",
                        day: "numeric",
                      })}
                    </Text>
                  )}
                  {!system && run && (
                    <Text
                      className={`text-xs font-t3-bold ${line.author === "human:desktop" ? "text-foreground" : "text-foreground-muted"}`}
                    >
                      {names.get(line.author) ?? "Unknown"} ·{" "}
                      {new Date(line.created_at).toLocaleTimeString(undefined, {
                        hour: "numeric",
                        minute: "2-digit",
                      })}
                    </Text>
                  )}
                  {system ? (
                    <Text
                      className={
                        system === "decision"
                          ? "text-xs text-emerald-600"
                          : "text-xs text-foreground-muted"
                      }
                    >
                      {system === "decision" ? "✓ " : ""}
                      {line.body}
                    </Text>
                  ) : (
                    <MobileLineBody body={line.body} decision={decision} />
                  )}
                </View>
              );
              return !system ? (
                <ControlPillMenu
                  key={line.message_id}
                  shouldOpenOnLongPress
                  actions={[
                    ...(!closed && !decision
                      ? [{ id: "decision", title: "Record as decision" }]
                      : []),
                    { id: "copy", title: "Copy" },
                  ]}
                  onPressAction={({ nativeEvent }) => {
                    if (nativeEvent.event === "copy") copyTextWithHaptic(line.body);
                    else if (nativeEvent.event === "decision")
                      void action({
                        action: "decision",
                        line: line.message_id,
                        mutationId: uuidv4(),
                      });
                  }}
                >
                  {content}
                </ControlPillMenu>
              ) : (
                <View key={line.message_id}>{content}</View>
              );
            })}
          </ScrollView>
          {newLines && (
            <Pressable
              onPress={() => {
                atBottom.current = true;
                setNewLines(false);
                scroll.current?.scrollToEnd({ animated: true });
              }}
            >
              <Text className="self-center text-xs text-foreground-muted">New lines ↓</Text>
            </Pressable>
          )}
          {closed ? (
            <Text className="border-t border-border p-4 text-xs text-foreground-muted">
              Closed by {names.get(view.meeting.closed_by ?? "") ?? "Human"} ·{" "}
              {view.meeting.closed_at ? listTime(view.meeting.closed_at) : ""}
            </Text>
          ) : (
            <View
              className="flex-row items-center gap-2 border-t border-border p-3"
              style={{ paddingBottom: keyboardVisible ? 12 : Math.max(insets.bottom, 12) }}
            >
              <TextInput
                className="flex-1 rounded-full border border-border px-4 py-2 text-foreground"
                placeholder="Message"
                maxLength={16000}
                value={body}
                onChangeText={setBody}
                multiline
              />
              <Pressable disabled={!body.trim() || busy || !!error} onPress={() => void send()}>
                <Text className="font-t3-bold text-primary">Send</Text>
              </Pressable>
            </View>
          )}
        </KeyboardAvoidingView>
      )}
    </>
  );
}

function MobileLineBody({ body, decision }: { body: string; decision: string | undefined }) {
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  return (
    <View>
      <Text
        accessible={false}
        pointerEvents="none"
        className="text-base"
        style={{ position: "absolute", opacity: 0, width: "100%" }}
        onTextLayout={(event) => setClipped(event.nativeEvent.lines.length > 8)}
      >
        {body}
      </Text>
      <Text className="text-base text-foreground" numberOfLines={expanded ? undefined : 8}>
        {body.split(/(https?:\/\/[^\s<>]+)/g).map((part, index) =>
          /^https?:\/\//.test(part) ? (
            <Text key={index} className="underline" onPress={() => void Linking.openURL(part)}>
              {part}
            </Text>
          ) : (
            part
          ),
        )}
        {decision ? ` ✓ ${decision}` : ""}
      </Text>
      {(clipped || expanded) && (
        <Pressable onPress={() => setExpanded((value) => !value)}>
          <Text className="text-xs text-foreground-muted">
            {expanded ? "Show less" : "Show more"}
          </Text>
        </Pressable>
      )}
    </View>
  );
}
