import type { StaticScreenProps } from "@react-navigation/native";
import {
  EnvironmentId,
  type BoardListFilters,
  type BoardListResult,
  type BoardDetailResult,
} from "@t3tools/contracts";
import {
  fetchBoardSnapshot,
  fetchBoardMessage,
  fetchBoardCatalog,
} from "@t3tools/client-runtime/state/board-http";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Pressable, ScrollView, View } from "react-native";
import { Markdown } from "react-native-nitro-markdown";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { ControlPill, ControlPillMenu } from "../../components/ControlPill";
import { SymbolView } from "../../components/AppSymbol";
import { runtime } from "../../lib/runtime";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { usePreparedConnection } from "../../state/session";
import { useEnvironmentServerConfig } from "../../state/entities";
import {
  SelectableMarkdownText,
  hasNativeSelectableMarkdownText,
} from "../../native/SelectableMarkdownText";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { useTurnlessReply } from "../turnless/useTurnlessHuman";

import { CompanyDirectoryContent } from "../turnless/CompanyDirectoryNotice";
import { companyProjectIds } from "../turnless/turnlessShell";
import { useTurnlessCompany } from "../turnless/useTurnlessCompany";

const PAGE_SIZE = 30;
const STATUSES = ["open", "in_progress", "blocked", "done"] as const;
const ignoreSettled = () => undefined;
const AUDIENCE = {
  seat: "To one seat",
  seats: "To several seats",
  team: "To the team",
  everyone: "To everyone",
};
const URGENCY = { now: "Now", normal: "Normal", fyi: "FYI" };

/** A message's audience and urgency, e.g. "To the team · Now". */
function messageBadge(message: {
  readonly audience?: keyof typeof AUDIENCE;
  readonly urgency?: keyof typeof URGENCY;
}) {
  if (!message.audience || !message.urgency) return null;
  return `${AUDIENCE[message.audience]} · ${URGENCY[message.urgency]}`;
}

function BoardBody({ body }: { readonly body: string }) {
  const styles = useMarkdownPreviewStyles();
  const openLink = (url: string) => {
    if (/^https?:\/\//i.test(url)) void tryOpenExternalUrl(url, "markdown-link");
    else
      Alert.alert(
        "Desktop artifact",
        "This link points to a file on your computer. Open it in Turnless on that computer.",
      );
  };
  return hasNativeSelectableMarkdownText() ? (
    <SelectableMarkdownText
      markdown={body}
      onLinkPress={openLink}
      textStyle={styles.nativeTextStyle}
    />
  ) : (
    <Markdown
      options={{ gfm: true }}
      styles={styles.styles}
      theme={styles.theme}
      renderers={styles.renderers}
    >
      {body}
    </Markdown>
  );
}

export function BoardRouteScreen({ route }: StaticScreenProps<{ environmentId: string }>) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const company = useTurnlessCompany(environmentId);
  const { current } = company;
  const projectIds = companyProjectIds(current);
  return (
    <CompanyDirectoryContent company={company}>
      <CompanyBoard
        key={JSON.stringify([environmentId, current?.id])}
        environmentId={environmentId}
        projectKey={JSON.stringify(projectIds)}
      />
    </CompanyDirectoryContent>
  );
}

function CompanyBoard({
  environmentId,
  projectKey,
}: {
  environmentId: EnvironmentId;
  projectKey: string;
}) {
  const insets = useSafeAreaInsets();
  const prepared = usePreparedConnection(environmentId);
  const config = useEnvironmentServerConfig(environmentId);
  const supported = config?.environment.capabilities.turnlessBoard === 1;
  const projectIds: ReadonlyArray<string> = useMemo(() => JSON.parse(projectKey), [projectKey]);
  const [filters, setFilters] = useState<BoardListFilters>({ offset: 0, limit: PAGE_SIZE });
  const [search, setSearch] = useState("");
  const [lastRead, setLastRead] = useState<{
    filters: BoardListFilters;
    result: BoardListResult;
  } | null>(null);
  const [detail, setDetail] = useState<BoardDetailResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [opening, setOpening] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [projects, setProjects] = useState<ReadonlyArray<{ projectId: string; title: string }>>([]);
  const [replyText, setReplyText] = useState("");
  const [replying, setReplying] = useState(false);
  const [replyNote, setReplyNote] = useState<string | null>(null);
  const sendReply = useTurnlessReply(environmentId, ignoreSettled);
  const generation = useRef(0);
  const detailGeneration = useRef(0);
  const canInspect = supported && Option.isSome(prepared);
  const replyScope = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    replyScope.current = filters.projectId === undefined ? null : Symbol();
    return () => {
      replyScope.current = null;
      generation.current++;
    };
  }, [filters.projectId]);

  useLayoutEffect(() => {
    setOpening(false);
    return () => {
      detailGeneration.current++;
    };
  }, [filters.projectId, prepared, supported]);
  const closeDetail = useCallback(() => {
    detailGeneration.current++;
    setDetail(null);
    setOpening(false);
    setDetailError(null);
  }, []);

  // Keep an open message on refresh as long as its project is still in scope.
  if (filters.projectId !== undefined && !projectIds.includes(filters.projectId)) {
    setFilters({ offset: 0, limit: PAGE_SIZE });
    setProjects([]);
    setLastRead(null);
    setDetail(null);
    setDetailError(null);
    setReplyText("");
    setReplying(false);
    setReplyNote(null);
    setSearch("");
  }
  const changeFilters = (patch: Partial<BoardListFilters>) => {
    if (patch.projectId !== undefined && !projectIds.includes(patch.projectId)) return;
    generation.current++;
    closeDetail();
    if (patch.projectId !== undefined && patch.projectId !== filters.projectId) {
      setReplyText("");
      setLastRead(null);
      setReplying(false);
      setReplyNote(null);
    }
    setFilters((old) => ({ ...old, offset: 0, ...patch }));
  };
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    setError(null);
    if (!supported || Option.isNone(prepared)) {
      setLoading(false);
      setError(
        supported
          ? "Your computer is disconnected. Reconnect to view its Board."
          : "Board is unavailable on this connection. Update the Turnless desktop app and reconnect.",
      );
      return;
    }
    setLoading(true);
    try {
      const catalog = await runtime.runPromise(
        Effect.gen(function* () {
          const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
          const remoteAuthorization = yield* Effect.serviceOption(RemoteEnvironmentAuthorization);
          return yield* fetchBoardCatalog({
            prepared: prepared.value,
            signer,
            remoteAuthorization,
            callerType: "phone",
          });
        }),
      );
      if (request !== generation.current) return;
      const companyProjects = catalog.projects.filter((project) =>
        projectIds.includes(project.projectId),
      );
      setProjects(companyProjects);
      if (companyProjects.length === 0) {
        setLastRead(null);
        closeDetail();
        setError("No Board is attached to this company's projects.");
        return;
      }
      if (
        filters.projectId !== undefined &&
        !companyProjects.some((p) => p.projectId === filters.projectId)
      ) {
        setLastRead(null);
        closeDetail();
        setError("This project's Board is no longer attached. Choose another project.");
        return;
      }
      if (filters.projectId === undefined) {
        setFilters((old) => ({
          ...old,
          projectId: companyProjects[0]!.projectId,
          offset: 0,
          agent: undefined,
        }));
        return;
      }
      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
          const remoteAuthorization = yield* Effect.serviceOption(RemoteEnvironmentAuthorization);
          return yield* fetchBoardSnapshot({
            prepared: prepared.value,
            signer,
            remoteAuthorization,
            callerType: "phone",
            filters,
          });
        }),
      );
      if (request === generation.current) setLastRead({ filters, result });
    } catch {
      if (request === generation.current)
        setError("Could not load Board. Check your connection and device access, then retry.");
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }, [closeDetail, filters, prepared, projectIds, supported]);
  useEffect(() => {
    void refresh();
    return () => {
      generation.current++;
    };
  }, [refresh]);
  const inspect = async (messageId: string) => {
    if (Option.isNone(prepared) || !supported || filters.projectId === undefined) return;
    const request = ++detailGeneration.current;
    setOpening(true);
    setDetailError(null);
    setDetail(null);
    try {
      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
          const remoteAuthorization = yield* Effect.serviceOption(RemoteEnvironmentAuthorization);
          return yield* fetchBoardMessage({
            prepared: prepared.value,
            signer,
            remoteAuthorization,
            callerType: "phone",
            messageId,
            ...(filters.projectId === undefined ? {} : { projectId: filters.projectId }),
          });
        }),
      );
      if (request === detailGeneration.current) setDetail(result);
    } catch {
      if (request === detailGeneration.current)
        setDetailError("Could not open this message. Refresh Board to retry.");
    } finally {
      if (request === detailGeneration.current) setOpening(false);
    }
  };
  const sendBoardReply = async () => {
    if (!detail || !filters.projectId || replying) return;
    const body = replyText.trim();
    if (!body) return;
    const scopeAtSend = replyScope.current;
    setReplying(true);
    setReplyNote(null);
    const outcome = await sendReply(filters.projectId, detail.message.id, body);
    if (scopeAtSend !== replyScope.current) return;
    setReplying(false);
    setReplyNote(outcome.message);
    if (outcome.ok) {
      setReplyText("");
      await inspect(detail.message.id);
    }
  };
  const scopedProjects = projects.filter((project) => projectIds.includes(project.projectId));
  const people = lastRead?.result.people ?? [];
  const list = lastRead?.filters === filters ? lastRead.result : null;
  const visibleError = detailError ?? error;
  const name = (id: string) => people.find((person) => person.id === id)?.title ?? id;
  const messageView = (message: BoardDetailResult["message"]) => (
    <View key={message.id} className="gap-3 border-b border-border p-4">
      <Text className="text-lg font-t3-bold text-foreground">{message.title}</Text>
      <Text className="text-sm text-foreground-muted">
        {name(message.author)} · {message.requestStatus.replaceAll("_", " ")} · r{message.revision}
      </Text>
      <Text className="text-xs text-foreground-muted">
        To {message.recipients.map((person) => name(person.id)).join(", ")}
        {message.requestOwner ? ` · Owner ${name(message.requestOwner)}` : ""}
      </Text>
      <Text className="text-xs text-foreground-muted">
        Created {new Date(message.createdAt).toLocaleString()} · Updated{" "}
        {new Date(message.updatedAt).toLocaleString()}
      </Text>
      {message.kind === "broadcast" ? (
        <Text className="text-sm text-foreground-muted">Announcement</Text>
      ) : null}
      {messageBadge(message) ? (
        <Text className="text-sm text-foreground-muted">{messageBadge(message)}</Text>
      ) : null}
      {message.archived ? <Text className="text-sm text-foreground-muted">Archived</Text> : null}
      {message.deferredUntil ? (
        <Text className="text-sm text-foreground-muted">
          Deferred until {new Date(message.deferredUntil).toLocaleString()}
        </Text>
      ) : null}
      <BoardBody body={message.body} />
      {message.delivery.map((delivery) => (
        <View key={`${delivery.recipientId}-${delivery.revision}-${delivery.state}`}>
          <Text className="text-xs text-foreground-muted">
            {name(delivery.recipientId)}: {delivery.state} · r{delivery.revision}
          </Text>
          {delivery.error ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => Alert.alert("Delivery details", delivery.error)}
            >
              <Text className="py-2 text-xs text-foreground-muted">View delivery details</Text>
            </Pressable>
          ) : null}
        </View>
      ))}
      <Text className="text-xs text-foreground-muted">
        {message.recipients
          .map((person) =>
            person.readRevision === 0
              ? `${name(person.id)}: unread`
              : `${name(person.id)}: read r${person.readRevision}`,
          )
          .join(" · ")}
      </Text>
    </View>
  );

  return (
    <View className="flex-1 bg-background">
      <View className="gap-3 border-b border-border p-4">
        <View className="flex-row items-center gap-2">
          {detail ? (
            <ControlPill label="All messages" variant="pill" onPress={closeDetail} />
          ) : (
            <TextInput
              className="min-w-0 flex-1 rounded-xl bg-card px-3 py-3 text-foreground"
              accessibilityLabel="Search Board"
              placeholder="Search messages"
              value={search}
              onChangeText={setSearch}
              returnKeyType="search"
              onSubmitEditing={() => changeFilters({ search })}
            />
          )}
          <ControlPill
            label="Refresh"
            variant="pill"
            disabled={loading || opening}
            onPress={() => {
              closeDetail();
              void refresh();
            }}
          />
        </View>
        {!detail ? (
          <View className="flex-row flex-wrap gap-2">
            {scopedProjects.length > 0 ? (
              <ControlPillMenu
                title="Project"
                actions={scopedProjects.map((p) => ({ id: p.projectId, title: p.title }))}
                onPressAction={({ nativeEvent }) =>
                  changeFilters({ projectId: nativeEvent.event, agent: undefined })
                }
              >
                <ControlPill
                  label={
                    scopedProjects.find((p) => p.projectId === filters.projectId)?.title ??
                    "Project"
                  }
                  variant="pill"
                />
              </ControlPillMenu>
            ) : null}
            <ControlPillMenu
              title="Status"
              actions={[
                { id: "all", title: "All statuses" },
                ...STATUSES.map((status) => ({ id: status, title: status.replaceAll("_", " ") })),
              ]}
              onPressAction={({ nativeEvent }) =>
                changeFilters({ status: STATUSES.find((status) => status === nativeEvent.event) })
              }
            >
              <ControlPill
                label={filters.status?.replaceAll("_", " ") ?? "All statuses"}
                variant="pill"
              />
            </ControlPillMenu>
            <ControlPillMenu
              title="People"
              actions={[
                { id: "", title: "All people" },
                ...people.map((person) => ({ id: person.id, title: person.title })),
              ]}
              onPressAction={({ nativeEvent }) =>
                changeFilters({ agent: nativeEvent.event || undefined })
              }
            >
              <ControlPill
                label={filters.agent ? name(filters.agent) : "All people"}
                variant="pill"
              />
            </ControlPillMenu>
            <ControlPill
              label={filters.announcementsOnly ? "Announcements ✓" : "Announcements"}
              variant="pill"
              onPress={() => changeFilters({ announcementsOnly: !filters.announcementsOnly })}
            />
            <ControlPill
              label={filters.includeArchived ? "Archived ✓" : "Archived"}
              variant="pill"
              onPress={() => changeFilters({ includeArchived: !filters.includeArchived })}
            />
          </View>
        ) : null}
      </View>
      {loading || opening ? (
        <ActivityIndicator className="p-4" accessibilityLabel="Loading Board" />
      ) : null}
      {visibleError ? (
        <Text accessibilityRole="alert" className="p-4 text-danger-foreground">
          {visibleError}
        </Text>
      ) : null}
      {detail ? (
        <ScrollView contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}>
          {messageView(detail.message)}
          <Text className="p-4 font-t3-bold text-foreground">
            Replies · {detail.replies.length}
          </Text>
          {detail.replies.map(messageView)}
          <View className="gap-3 p-4">
            {filters.projectId ? (
              <>
                <TextInput
                  className="min-h-[80px] rounded-xl bg-card px-3 py-3 text-foreground"
                  accessibilityLabel="Your reply"
                  placeholder="Reply to this message"
                  value={replyText}
                  onChangeText={setReplyText}
                  multiline
                />
                <ControlPill
                  label={replying ? "Sending…" : "Send reply"}
                  variant="pill"
                  disabled={replying || replyText.trim().length === 0}
                  onPress={() => void sendBoardReply()}
                />
              </>
            ) : (
              <Text className="text-xs text-foreground-muted">Choose a project to reply.</Text>
            )}
            {replyNote ? (
              <Text accessibilityRole="alert" className="text-sm text-foreground-muted">
                {replyNote}
              </Text>
            ) : null}
          </View>
        </ScrollView>
      ) : (
        <FlatList
          data={list?.posts ?? []}
          keyExtractor={(post) => post.id}
          renderItem={({ item }) => (
            <Pressable
              accessibilityRole="button"
              disabled={!canInspect}
              onPress={() => void inspect(item.id)}
              className="flex-row items-center gap-3 border-b border-border px-4 py-3"
            >
              <View className="min-w-0 flex-1 gap-1">
                <Text className="font-t3-bold text-foreground">{item.title}</Text>
                <Text className="text-sm text-foreground-muted">
                  {name(item.author)} · {item.requestStatus.replaceAll("_", " ")} · r{item.revision}
                </Text>
                {item.kind === "broadcast" ? (
                  <Text className="text-xs text-foreground-muted">Announcement</Text>
                ) : null}
                {messageBadge(item) ? (
                  <Text className="text-xs text-foreground-muted">{messageBadge(item)}</Text>
                ) : null}
              </View>
              <SymbolView
                name="chevron.right"
                size={14}
                tintColorClassName="accent-icon"
                type="monochrome"
              />
            </Pressable>
          )}
          ListEmptyComponent={
            list && !loading && !opening && !visibleError ? (
              <Text className="p-4 text-foreground-muted">No matching messages.</Text>
            ) : null
          }
        />
      )}
      {!detail && list ? (
        <View
          className="flex-row items-center justify-between border-t border-border p-3"
          style={{ paddingBottom: Math.max(insets.bottom, 12) }}
        >
          <ControlPill
            label="Previous"
            variant="pill"
            disabled={loading || !filters.offset}
            onPress={() =>
              changeFilters({ offset: Math.max(0, (filters.offset ?? 0) - PAGE_SIZE) })
            }
          />
          <Text className="text-xs text-foreground-muted">
            {list.total ? (filters.offset ?? 0) + 1 : 0}–
            {Math.min((filters.offset ?? 0) + PAGE_SIZE, list.total)} of {list.total}
          </Text>
          <ControlPill
            label="Next"
            variant="pill"
            disabled={loading || (filters.offset ?? 0) + PAGE_SIZE >= list.total}
            onPress={() => changeFilters({ offset: (filters.offset ?? 0) + PAGE_SIZE })}
          />
        </View>
      ) : null}
    </View>
  );
}
