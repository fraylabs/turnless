import { useCallback, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "@tanstack/react-router";
import { DndContext, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { EllipsisIcon, MessageCircleIcon, PinIcon, PinOffIcon, PlusIcon } from "lucide-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useThreadActions } from "../../hooks/useThreadActions";
import { useThreadActionMenu } from "../../hooks/useThreadActionMenu";
import { startNewThreadFromContext } from "../../lib/chatThreadActions";
import { usePrimarySettings } from "../../hooks/useSettings";
import {
  readEnvironmentSupportsActiveReorder,
  readEnvironmentSupportsPinReorder,
  readEnvironmentSupportsPinning,
  useProjects,
  useThreadShells,
} from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useUiStateStore } from "../../uiStateStore";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { animateSidebarLayoutChanges, hasUnseenCompletion } from "../../components/Sidebar.logic";
import { SidebarDragLifecycle, SidebarPointerSensor } from "../../components/Sidebar.pointer";
import {
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
  planPinnedReorder,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { SidebarChromeFooter } from "../../components/sidebar/SidebarChrome";
import { SidebarContent, useSidebar } from "../../components/ui/sidebar";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../../components/ui/dialog";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { useCompanyScope } from "./CompanyScope";
import { seatFirstSite } from "./Browser.logic";
import { useSidebarBrowser } from "./BrowserFeed";
import { HumanNavigation } from "./HumanNavigation";
import { TeamCharacter } from "./TeamCharacter";
import { SidebarTeamDetail, useSidebarTeamIndex, useSidebarTeamRow } from "./SidebarTeam";
import { sidebarCharacters, teamThreadKey, withNativeWait } from "./SidebarTeam.logic";
import {
  attentionCount,
  chatsTabSelection,
  NO_PROJECT_MARK,
  runningAgentRows,
  threadTab,
  type ListTab,
} from "./CompanyList.logic";
import { CompanyHeader } from "./CompanyHeader";
import { GlobeLink } from "./GlobeLink";
import { AgentListItem, ListTabs, MeetingRow, StateDot } from "./CompanyListParts";
import { useMeetingFeed } from "./MeetingFeed";
import { ThreadRolePicker } from "./ThreadRolePicker";
import { CompanyFolderEntry, FolderPathEntry } from "./CompanyFolderEntry";
import { toastManager } from "../../components/ui/toast";
import { AgentPermissionsSection } from "./AgentPermissionsSection";
import { useHumanFeed } from "./HumanFeed";
import { formatWhen } from "./time";

/** Companies own Boards; teams group rostered native threads without moving their history. */
export function CompanySidebar({
  initialTab = "characters",
}: { readonly initialTab?: ListTab } = {}) {
  const scope = useCompanyScope();
  const environmentId = usePrimaryEnvironmentId();
  const threads = useThreadShells();
  const [settings, setSettings] = useState<{
    name: string;
    folder: string;
    threadIds: ReadonlyArray<string>;
  } | null>(null);
  const rosterAdministrators = usePrimarySettings((settings) => settings.rosterAdministrators);
  const company = scope?.current;
  const live = threads.filter(
    (t) =>
      t.environmentId === environmentId &&
      t.archivedAt === null &&
      company?.projectIds.includes(t.projectId),
  );
  const projects = useProjects();
  const [tab, setTab] = useState<ListTab>(initialTab);
  const pinned = sortPinnedThreadsByOrderKey(live.filter((thread) => thread.pinnedAt !== null));
  const active = sortActiveThreadsByOrderKey(live.filter((thread) => thread.pinnedAt === null));
  const projectOf = (thread: EnvironmentThreadShell) => {
    const project = projects.find(
      (candidate) =>
        candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
    );
    return project ? { title: project.title, scratch: project.scratch === true } : undefined;
  };
  // Team membership comes from the Board's roster; the company list covers the feed's first read.
  const teamIndex = useSidebarTeamIndex();
  const feedReady = useHumanFeed().read.status === "ready";
  const rostered = new Set(company?.teams.flatMap((team) => team.threadIds) ?? []);
  const isOnTeam = (thread: EnvironmentThreadShell) =>
    feedReady
      ? teamIndex.has(teamThreadKey(thread.environmentId, thread.id))
      : rostered.has(thread.id);
  const teamRowOf = (thread: EnvironmentThreadShell) =>
    teamIndex.get(teamThreadKey(thread.environmentId, thread.id));
  // Characters only: an ephemeral one-shot hire never gets a row of its own.
  const isEphemeralHire = (thread: EnvironmentThreadShell) =>
    teamRowOf(thread)?.agent.ephemeral === true;
  // Once the feed has read the roster, characters are one flat list without stopped
  // ones; plain chats keep their project groups below.
  const listedCharacters = feedReady
    ? sidebarCharacters(
        active.filter((thread) => isOnTeam(thread)),
        teamRowOf,
      )
    : [];
  // Plain chats by project; former scratch chats share one "No project" group. An agent
  // is never a chat row: it shows in the Agents tab.
  const tabOf = (thread: EnvironmentThreadShell) =>
    threadTab({
      feedReady,
      onTeam: isOnTeam(thread),
      ephemeral: isEphemeralHire(thread),
      kind: thread.kind,
    });
  const isPlainChat = (thread: EnvironmentThreadShell) => tabOf(thread) === "chats";
  const { groups: listedProjectGroups, pinnedChats } = chatsTabSelection({
    pinned,
    active,
    isPlainChat,
    projectOf,
  });
  const pinnedCharacters = pinned.filter((thread) => isOnTeam(thread) && !isEphemeralHire(thread));
  // Every listed character's row, with an approval or question waiting in its own chat.
  const characterRows = live
    .filter((thread) => tabOf(thread) === "characters")
    .map((thread) => withNativeWait(teamRowOf(thread), thread));
  const attention = attentionCount(characterRows);
  const agentRows = runningAgentRows(characterRows);
  const openMeetings = useMeetingFeed().meetings.filter((room) => room.state === "open");
  const byKey = useMemo(
    () => new Map(live.map((thread) => [teamThreadKey(thread.environmentId, thread.id), thread])),
    [live],
  );
  const threadActions = useThreadActions();
  const dragSensorRef = useRef<SidebarPointerSensor | null>(null);
  const attachDragSensor = useCallback((sensor: SidebarPointerSensor) => {
    dragSensorRef.current = sensor;
  }, []);
  const finishDragSensor = useCallback(() => {
    dragSensorRef.current = null;
  }, []);
  const cancelDrag = useCallback(() => {
    dragSensorRef.current?.cancel();
  }, []);
  const sensors = useSensors(
    useSensor(SidebarPointerSensor, {
      distance: 6,
      onAttach: attachDragSensor,
      onFinish: finishDragSensor,
    }),
  );
  const pinnedKeysById = useMemo(
    () =>
      new Map(
        live.map((thread) => [teamThreadKey(thread.environmentId, thread.id), thread.pinOrderKey]),
      ),
    [live],
  );
  const activeKeysById = useMemo(
    () =>
      new Map(
        live.map((thread) => [
          teamThreadKey(thread.environmentId, thread.id),
          thread.activeOrderKey,
        ]),
      ),
    [live],
  );
  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (event.over === null) return;
      const activeKey = String(event.active.id);
      const overKey = String(event.over.id);
      if (activeKey === overKey) return;
      const moving = byKey.get(activeKey);
      const over = byKey.get(overKey);
      if (!moving || !over || (moving.pinnedAt !== null) !== (over.pinnedAt !== null)) return;
      const pinnedGroup = moving.pinnedAt !== null;
      // Unpinned chats reorder only within their own project (all scratch projects are one).
      const groupKeyOf = (thread: EnvironmentThreadShell) =>
        projectOf(thread)?.scratch ? "no-project" : thread.projectId;
      if (!pinnedGroup && groupKeyOf(moving) !== groupKeyOf(over)) return;
      const group = pinnedGroup
        ? pinned
        : active.filter((thread) => groupKeyOf(thread) === groupKeyOf(moving));
      const order = group.map((thread) => teamThreadKey(thread.environmentId, thread.id));
      const from = order.indexOf(activeKey);
      const to = order.indexOf(overKey);
      if (from < 0 || to < 0) return;
      const [moved] = order.splice(from, 1);
      if (moved === undefined) return;
      order.splice(to, 0, moved);
      const assignments = planPinnedReorder({
        orderedIds: order,
        keysById: pinnedGroup ? pinnedKeysById : activeKeysById,
        movedId: activeKey,
      });
      if (assignments.length === 0) return;
      void (async () => {
        for (const assignment of assignments) {
          const thread = byKey.get(assignment.id);
          if (!thread) continue;
          const target = scopeThreadRef(thread.environmentId, thread.id);
          const result = pinnedGroup
            ? await threadActions.reorderPinnedThread(target, assignment.orderKey)
            : await threadActions.reorderActiveThread(target, assignment.orderKey);
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add({
              type: "error",
              title: pinnedGroup ? "Failed to reorder pinned threads" : "Failed to reorder threads",
              description: error instanceof Error ? error.message : "An error occurred.",
            });
            return;
          }
        }
      })();
    },
    [active, activeKeysById, byKey, pinned, pinnedKeysById, projects, threadActions],
  );
  const attemptPin = useCallback(
    async (thread: EnvironmentThreadShell) => {
      const result =
        thread.pinnedAt === null
          ? await threadActions.pinThread(scopeThreadRef(thread.environmentId, thread.id))
          : await threadActions.confirmAndUnpinThread(
              scopeThreadRef(thread.environmentId, thread.id),
            );
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: thread.pinnedAt === null ? "Failed to pin thread" : "Failed to unpin thread",
          description: error instanceof Error ? error.message : "An error occurred.",
        });
      }
    },
    [threadActions],
  );
  const keysOf = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
    threads.map((thread) => teamThreadKey(thread.environmentId, thread.id));
  return (
    <>
      <CompanyHeader onTeamSettings={(team) => setSettings(team)} />
      <HumanNavigation />
      {scope?.error ? (
        <div role="alert" className="px-4 py-3 text-xs text-muted-foreground">
          {scope.error}
          <Button variant="ghost" size="compact" onClick={scope.refresh}>
            Try again
          </Button>
        </div>
      ) : null}
      <ListTabs tab={tab} onTab={setTab} attention={attention} />
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <SidebarDragLifecycle onUnmount={cancelDrag} />
        <SidebarContent className="gap-0 px-2 pb-3">
          {tab === "characters" ? (
            <ul aria-label="Characters" className="grid gap-0.5">
              <SortableContext
                items={keysOf(pinnedCharacters)}
                strategy={verticalListSortingStrategy}
              >
                {pinnedCharacters.map((thread) => (
                  <AgentRow
                    key={teamThreadKey(thread.environmentId, thread.id)}
                    thread={thread}
                    draggable={readEnvironmentSupportsPinReorder(thread.environmentId)}
                    onTogglePin={() => void attemptPin(thread)}
                  />
                ))}
              </SortableContext>
              <SortableContext
                items={keysOf(listedCharacters)}
                strategy={verticalListSortingStrategy}
              >
                {listedCharacters.map((thread) => (
                  <AgentRow
                    key={teamThreadKey(thread.environmentId, thread.id)}
                    thread={thread}
                    draggable={readEnvironmentSupportsActiveReorder(thread.environmentId)}
                    onTogglePin={() => void attemptPin(thread)}
                  />
                ))}
              </SortableContext>
            </ul>
          ) : null}
          {tab === "agents" ? (
            <ul aria-label="Agents" className="grid gap-0.5">
              {agentRows.map((agent) => (
                <AgentListItem key={`${agent.characterId}:${agent.id}`} agent={agent} />
              ))}
              {agentRows.length === 0 ? (
                <li className="list-none px-1.5 py-3 text-xs text-muted-foreground">
                  No agents running.
                </li>
              ) : null}
            </ul>
          ) : null}
          {tab === "chats" ? (
            <ul aria-label="Chats" className="grid gap-0.5">
              {openMeetings.map((room) => (
                <MeetingRow key={room.id} room={room} />
              ))}
              <SortableContext
                items={keysOf(pinnedChats.map((chat) => chat.thread))}
                strategy={verticalListSortingStrategy}
              >
                {pinnedChats.map(({ thread, noProject }) => (
                  <AgentRow
                    key={teamThreadKey(thread.environmentId, thread.id)}
                    thread={thread}
                    plain
                    projectMark={noProject ? NO_PROJECT_MARK : null}
                    draggable={readEnvironmentSupportsPinReorder(thread.environmentId)}
                    onTogglePin={() => void attemptPin(thread)}
                  />
                ))}
              </SortableContext>
              {listedProjectGroups.map((group) => (
                <li key={group.key} className="list-none">
                  <p className="truncate px-1.5 pb-1 pt-3 text-[11px] font-medium text-muted-foreground">
                    {group.title}
                  </p>
                  <ul aria-label={`${group.title} chats`} className="grid gap-0.5">
                    <SortableContext
                      items={group.threads.map((thread) =>
                        teamThreadKey(thread.environmentId, thread.id),
                      )}
                      strategy={verticalListSortingStrategy}
                    >
                      {group.threads.map((thread) => (
                        <AgentRow
                          key={teamThreadKey(thread.environmentId, thread.id)}
                          thread={thread}
                          plain
                          draggable={readEnvironmentSupportsActiveReorder(thread.environmentId)}
                          onTogglePin={() => void attemptPin(thread)}
                        />
                      ))}
                    </SortableContext>
                  </ul>
                </li>
              ))}
            </ul>
          ) : null}
        </SidebarContent>
      </DndContext>
      <NewChatButton />
      <SidebarChromeFooter />
      <Dialog
        open={settings !== null}
        onOpenChange={(open) => {
          if (!open) setSettings(null);
        }}
      >
        <DialogPopup className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{settings?.name} team</DialogTitle>
          </DialogHeader>
          <CompanyFolderEntry />
          {settings ? (
            <FolderPathEntry label="Default working folder" folder={settings.folder} borderBottom />
          ) : null}
          <div className="grid gap-1 px-6 pb-6 text-sm">
            <p className="text-xs font-medium text-muted-foreground">Administrators</p>
            {(() => {
              const admins = (settings?.threadIds ?? []).filter((id) =>
                rosterAdministrators.includes(id),
              );
              if (admins.length === 0) return <p>None</p>;
              return (
                <ul className="space-y-1">
                  {admins.map((id) => (
                    <li key={id} className="truncate">
                      {threads.find((t) => t.id === id)?.title ?? "Unnamed agent"}
                    </li>
                  ))}
                </ul>
              );
            })()}
          </div>
        </DialogPopup>
      </Dialog>
    </>
  );
}

/** One plain chat entry point; ⌘N runs the same path in _chat.tsx. */
function NewChatButton() {
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  return (
    <button
      type="button"
      onClick={() =>
        void startNewThreadFromContext({
          activeDraftThread,
          activeThread: activeThread ?? undefined,
          defaultProjectRef,
          handleNewThread,
        })
      }
      className="mx-3 my-1 flex shrink-0 items-center gap-2 rounded-md px-3 py-2 text-left text-sm font-medium outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring"
    >
      <PlusIcon className="size-4" />
      New chat
    </button>
  );
}

function AgentRow({
  thread,
  plain = false,
  projectMark = null,
  draggable,
  onTogglePin,
}: {
  thread: EnvironmentThreadShell;
  plain?: boolean;
  /** Under a pinned chat's name: "No project" for a former scratch chat. */
  projectMark?: string | null;
  draggable: boolean;
  onTogglePin: () => void;
}) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(thread.title);
  const skipRenameBlurRef = useRef(false);
  const row = useSidebarTeamRow(thread);
  const browser = useSidebarBrowser();
  const site = plain ? null : seatFirstSite(browser, thread.id);
  const [roleOpen, setRoleOpen] = useState(false);
  const location = useLocation();
  const { isMobile, setOpenMobile } = useSidebar();
  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const key = teamThreadKey(thread.environmentId, thread.id);
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const beginRename = useCallback(() => {
    skipRenameBlurRef.current = false;
    setRenameDraft(thread.title);
    setRenaming(true);
  }, [thread.title]);
  const { openMenu } = useThreadActionMenu({
    threadRef,
    projectCwd: null,
    onStartRename: beginRename,
    onTeam: !plain,
    // A plain chat picks its skill role from its own menu.
    ...(plain ? { onSkillRole: () => setRoleOpen(true) } : {}),
  });
  const sortable = useSortable({
    id: key,
    disabled: { draggable: !draggable },
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  const visited = useUiStateStore((s) => s.threadLastVisitedAtById[key]);
  const markVisited = useUiStateStore((s) => s.markThreadVisited);
  const unread = hasUnseenCompletion({ ...thread, lastVisitedAt: visited });
  const params = buildThreadRouteParams({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const active = location.pathname.endsWith(`/${thread.id}`);
  // A character's row opens its own page (its chat is a button there); a chat opens the chat.
  const rowTarget = plain
    ? ({ to: "/$environmentId/$threadId", params } as const)
    : ({ to: "/character/$threadId", params: { threadId: thread.id } } as const);
  const supportsPinning = readEnvironmentSupportsPinning(thread.environmentId);
  const commitRename = () => {
    const title = renameDraft.trim();
    setRenaming(false);
    if (!title) {
      toastManager.add({ type: "warning", title: "Thread title cannot be empty" });
      return;
    }
    if (title === thread.title) return;
    void updateThreadMetadata({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, title },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Failed to rename thread",
          description: error instanceof Error ? error.message : "An error occurred.",
        });
      }
    });
  };
  return (
    <li
      ref={sortable.setNodeRef}
      className={cn(
        "group relative flex min-w-0 list-none flex-col rounded-lg",
        active ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/60",
        sortable.isDragging && "z-10 opacity-80",
      )}
      style={{
        transform: CSS.Translate.toString(sortable.transform),
        transition: sortable.transition,
      }}
      {...sortable.listeners}
      onContextMenu={(event) => {
        event.preventDefault();
        openMenu({ x: event.clientX, y: event.clientY });
      }}
    >
      <div className="flex min-w-0 items-center">
        {renaming ? (
          <input
            autoFocus
            value={renameDraft}
            onChange={(event) => setRenameDraft(event.currentTarget.value)}
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Enter") {
                skipRenameBlurRef.current = true;
                commitRename();
              }
              if (event.key === "Escape") {
                skipRenameBlurRef.current = true;
                setRenaming(false);
              }
            }}
            onBlur={() => {
              if (skipRenameBlurRef.current) {
                skipRenameBlurRef.current = false;
                return;
              }
              commitRename();
            }}
            aria-label="Thread name"
            className="mx-1 min-w-0 flex-1 rounded border bg-background px-1.5 py-1 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        ) : (
          <Link
            {...rowTarget}
            onClick={() => {
              markVisited(key, new Date().toISOString());
              if (isMobile) setOpenMobile(false);
            }}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg py-2 pl-1.5 pr-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-current={active ? "page" : undefined}
          >
            {plain ? (
              <MessageCircleIcon className="size-4 shrink-0 text-muted-foreground" />
            ) : (
              <TeamCharacter
                id={thread.id}
                size={24}
                live
                fallback={<span className="size-5 rounded-full bg-muted" />}
              />
            )}
            <span className="flex min-w-0 flex-1 flex-col items-start">
              <span className="flex w-full min-w-0 items-center gap-1.5">
                <span
                  className={cn(
                    "truncate text-[13px]",
                    unread || active ? "font-semibold" : "font-medium",
                  )}
                >
                  {thread.title}
                </span>
                {!plain && row ? <StateDot state={row.state} /> : null}
              </span>
              {plain && projectMark ? (
                <span className="max-w-full truncate text-[10px] leading-4 text-muted-foreground">
                  {projectMark}
                </span>
              ) : null}
              {!plain ? (
                // Under the name, so a role never cuts the chat's name short.
                <span className="max-w-full truncate rounded-full bg-primary/10 px-1.5 text-[10px] font-medium leading-4 text-primary">
                  {row?.agent.role || "Team"}
                </span>
              ) : null}
            </span>
            {unread ? (
              <span
                aria-label="1 unread result"
                className="flex size-4 shrink-0 items-center justify-center rounded-full bg-primary/12 text-[10px] font-medium text-primary"
              >
                1
              </span>
            ) : null}
          </Link>
        )}
        {!plain && row?.agent.openTasks ? (
          <span
            aria-label={`${row.agent.openTasks} open issues`}
            className="mr-1 shrink-0 text-[11px] tabular-nums text-muted-foreground"
          >
            {row.agent.openTasks}
          </span>
        ) : null}
        {site ? <GlobeLink seat={thread.id} site={site} /> : null}
        {supportsPinning ? (
          <button
            type="button"
            aria-label={thread.pinnedAt === null ? `Pin ${thread.title}` : `Unpin ${thread.title}`}
            aria-pressed={thread.pinnedAt !== null}
            title={thread.pinnedAt === null ? "Pin" : "Unpin"}
            onClick={(event) => {
              event.stopPropagation();
              onTogglePin();
            }}
            onPointerDown={(event) => event.stopPropagation()}
            className={cn(
              "mr-0.5 shrink-0 rounded p-1 text-muted-foreground outline-none hover:bg-sidebar-accent hover:text-foreground focus-visible:opacity-100",
              thread.pinnedAt === null
                ? "opacity-0 group-hover:opacity-100"
                : "opacity-100 text-primary",
            )}
          >
            {thread.pinnedAt === null ? (
              <PinIcon className="size-3.5" />
            ) : (
              <PinOffIcon className="size-3.5" />
            )}
          </button>
        ) : null}
        {!plain ? (
          <button
            type="button"
            aria-label={thread.title + " agent settings"}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => setSettingsOpen(true)}
            className="mr-0.5 shrink-0 rounded p-1 text-muted-foreground opacity-0 outline-none hover:bg-sidebar-accent hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
          >
            <EllipsisIcon className="size-3.5" />
          </button>
        ) : null}
        {!plain ? (
          <AgentSettings thread={thread} open={settingsOpen} onOpenChange={setSettingsOpen} />
        ) : null}
      </div>
      {!plain && row ? (
        <div className="pb-1.5">
          <SidebarTeamDetail row={row} waitingOpensInbox />
        </div>
      ) : null}
      {plain ? (
        <Dialog open={roleOpen} onOpenChange={setRoleOpen}>
          <DialogPopup className="max-w-sm">
            <DialogHeader>
              <DialogTitle>{thread.title}: skills</DialogTitle>
            </DialogHeader>
            <div className="px-6 pb-6">
              <ThreadRolePicker
                environmentId={thread.environmentId}
                threadId={thread.id}
                title={thread.title}
              />
            </div>
          </DialogPopup>
        </Dialog>
      ) : null}
    </li>
  );
}

function AgentSettings({
  thread,
  open,
  onOpenChange,
}: {
  thread: EnvironmentThreadShell;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const company = useCompanyScope()?.current;
  const administrators = usePrimarySettings((settings) => settings.rosterAdministrators);
  const human = useHumanFeed();
  const team = company?.teams.find((candidate) => candidate.threadIds.includes(thread.id));
  const permissionAgent =
    human.read.status === "ready"
      ? human.read.snapshot.agents.find((agent) => agent.id === thread.id)
      : undefined;
  const permissionInput = {
    administrator: administrators.includes(thread.id),
    teamFolder: team?.folder ?? null,
    writeExceptions: company?.writeExceptions ?? [],
    ...(permissionAgent?.secretGrants ? { secretGrants: permissionAgent.secretGrants } : {}),
    ...(permissionAgent?.tools ? { tools: permissionAgent.tools } : {}),
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{thread.title}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-3 px-6 pb-6">
          <AgentPermissionsSection input={permissionInput} />
          <dl aria-label="Status" className="grid gap-2 text-sm">
            <div className="grid grid-cols-[7rem_1fr] gap-2">
              <dt className="text-muted-foreground">Model</dt>
              <dd>{thread.modelSelection.model}</dd>
            </div>
            <div className="grid grid-cols-[7rem_1fr] gap-2">
              <dt className="text-muted-foreground">Last active</dt>
              <dd>
                {permissionAgent?.lastActiveAt
                  ? formatWhen(permissionAgent.lastActiveAt, Date.now())
                  : "Not yet"}
              </dd>
            </div>
            <div className="grid grid-cols-[7rem_1fr] gap-2">
              <dt className="text-muted-foreground">Working on</dt>
              <dd>{permissionAgent?.current?.title ?? "Nothing right now"}</dd>
            </div>
            <div className="grid grid-cols-[7rem_1fr] gap-2">
              <dt className="text-muted-foreground">Next</dt>
              <dd>{permissionAgent?.next?.title ?? "Nothing queued"}</dd>
            </div>
            <div className="grid grid-cols-[7rem_1fr] gap-2">
              <dt className="text-muted-foreground">Next run</dt>
              <dd>
                {permissionAgent?.nextRun
                  ? `${permissionAgent.nextRun.title}, ${formatWhen(permissionAgent.nextRun.at, Date.now())}`
                  : "None"}
              </dd>
            </div>
          </dl>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
