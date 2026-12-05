import { Link } from "@tanstack/react-router";
import { CircleCheckBigIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/skeleton";
import { cn } from "../../lib/utils";
import { Filter } from "./Filter";
import type { HumanActions } from "./actions";
import { scopeKey } from "./model";
import { TeamCharacter } from "./TeamCharacter";
import { formatWhen, humanizeStamps } from "./time";
import { PageEmpty, PageNotice, PageToolbar, StaleLine } from "./TurnlessPage";
import "./turnless.css";
import { ownerKey, taskKey, workColumn, workColumns } from "./work-model";
import type {
  WorkDependency,
  WorkOwner,
  WorkReadState,
  WorkSnapshot,
  WorkTask,
} from "./work-ports";

import { useCompanyScope } from "./CompanyScope";
const GROUP_LIMIT = 5;
const EMPTY_COLUMN: Record<(typeof workColumns)[number], string> = {
  Queued: "Nothing queued",
  "In progress": "Nobody is working on anything",
  Waiting: "Nothing is waiting",
  Done: "Nothing finished yet",
};
const COLUMN_LIMIT = 20;
const STALE_WAIT_MS = 24 * 60 * 60 * 1000;

/**
 * One board across projects, always four columns side by side. Queued work is
 * grouped by agent in its real queue order, with the next task marked; changing
 * that order isn't offered until the engine supports it.
 */
export function Work({
  read,
  now,
  onRefresh,
}: {
  readonly read: WorkReadState;
  readonly now: number;
  readonly actions?: HumanActions;
  readonly onRefresh: () => void;
}) {
  const snapshot =
    read.status === "ready"
      ? read.snapshot
      : read.status === "unavailable"
        ? read.previous
        : undefined;
  const [project, setProject] = useState("all");
  const companyScope = useCompanyScope();
  const company = companyScope?.current;
  const hasCharacters = !company || company.teams.some((team) => team.threadIds.length > 0);
  const teamOf = (id: string) => company?.teams.find((team) => team.threadIds.includes(id));
  const [owner, setOwner] = useState("all");
  const [view, setView] = useState<"work" | "happening">("work");
  const current =
    read.status === "ready" &&
    read.snapshot.freshness === "current" &&
    read.snapshot.coverage === "complete";
  const tasks = (snapshot?.tasks ?? []).filter(
    (task) =>
      (project === "all" ||
        (company ? teamOf(task.owner.id)?.id === project : scopeKey(task.target) === project)) &&
      (owner === "all" || ownerKey(task.owner) === owner),
  );
  const displayTasks = tasks.map((task) =>
    company ? { ...task, projectName: teamOf(task.owner.id)?.name ?? "" } : task,
  );
  const owners = [
    ...new Map((snapshot?.tasks ?? []).map((task) => [ownerKey(task.owner), task.owner])).values(),
  ];
  const manyProjects =
    project === "all" && (company ? company.teams.length : (snapshot?.projects.length ?? 0)) > 1;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageToolbar>
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant={view === "work" ? "secondary" : "ghost"}
            aria-pressed={view === "work"}
            onClick={() => setView("work")}
          >
            Work
          </Button>
          <Button
            size="sm"
            variant={view === "happening" ? "secondary" : "ghost"}
            aria-pressed={view === "happening"}
            onClick={() => setView("happening")}
          >
            What’s happening
          </Button>
        </div>
        {view === "work" && hasCharacters ? (
          <>
            <Filter
              label={companyScope ? "Team" : "Project"}
              value={project}
              items={[
                { value: "all", label: companyScope ? "All teams" : "All projects" },
                ...(company
                  ? company.teams.map((t) => ({ value: t.id, label: t.name }))
                  : (snapshot?.projects ?? []).map((p) => ({ value: scopeKey(p), label: p.name }))),
              ]}
              onChange={setProject}
            />
            <Filter
              label="Agent"
              value={owner}
              items={[
                { value: "all", label: "All agents" },
                ...owners.map((o) => ({ value: ownerKey(o), label: o.name })),
              ]}
              onChange={setOwner}
            />
          </>
        ) : null}
      </PageToolbar>
      {read.status === "unavailable" && !read.previous ? (
        <PageNotice onRefresh={onRefresh}>{read.reason}</PageNotice>
      ) : null}
      {snapshot && !current ? (
        <StaleLine updatedAt={snapshot.capturedAt} now={now} onRefresh={onRefresh}>
          {read.status === "unavailable"
            ? "Work is out of date"
            : snapshot.coverage === "partial"
              ? "Some work is unavailable"
              : "Work is out of date"}
        </StaleLine>
      ) : null}
      {view === "happening" && snapshot ? (
        <WhatsHappening
          projects={snapshot.projects.filter((item) => {
            if (project === "all") return true;
            if (company)
              return (
                company.teams
                  .find((team) => team.id === project)
                  ?.projectIds.includes(item.projectId) ?? false
              );
            return scopeKey(item) === project;
          })}
        />
      ) : null}
      {read.status === "loading" && view === "work" ? (
        <div
          role="status"
          aria-label="Loading Work"
          className="grid grid-cols-[repeat(4,minmax(180px,1fr))] gap-3 overflow-hidden"
        >
          {workColumns.map((column) => (
            <Skeleton key={column} className="h-40 rounded-lg" />
          ))}
        </div>
      ) : null}
      {snapshot && view === "work" && snapshot.tasks.length === 0 ? (
        <PageEmpty
          title="No tasks yet"
          description="Assign a task to a character from its page or from the Inbox, and it shows up here. Your first character starts once an account is connected in Settings."
        />
      ) : snapshot && view === "work" ? (
        <div className="tl-thin-scroll -mx-6 grid h-[calc(100dvh-10rem)] min-w-0 grid-cols-[repeat(4,minmax(180px,1fr))] items-start gap-3 overflow-x-auto px-6 pb-2">
          {workColumns.map((column) => {
            const columnTasks = displayTasks.filter((task) => workColumn(task) === column);
            return (
              <section
                key={column}
                aria-label={column}
                className="tl-thin-scroll @container/work-column flex max-h-full min-w-0 flex-col gap-1.5 overflow-y-auto"
              >
                <h2 className="sticky top-0 z-10 flex h-7 shrink-0 items-center gap-2 bg-background px-1 text-xs font-medium text-muted-foreground">
                  {column}
                  <span className="rounded-full bg-muted px-1.5 tabular-nums">
                    {columnTasks.length}
                  </span>
                </h2>
                {columnTasks.length === 0 ? (
                  <p className="px-1 text-xs text-muted-foreground">{EMPTY_COLUMN[column]}</p>
                ) : column === "Queued" ? (
                  owners
                    .filter((o) => columnTasks.some((task) => ownerKey(task.owner) === ownerKey(o)))
                    .map((o) => {
                      const queue = snapshot.queues.find((q) => ownerKey(q.owner) === ownerKey(o));
                      const positions = new Map(
                        (queue?.tasks ?? []).map((ref, index) => [taskKey(ref), index]),
                      );
                      const owned = columnTasks
                        .filter((task) => ownerKey(task.owner) === ownerKey(o))
                        .toSorted(
                          (a, b) =>
                            (positions.get(taskKey(a.target)) ?? Number.MAX_SAFE_INTEGER) -
                            (positions.get(taskKey(b.target)) ?? Number.MAX_SAFE_INTEGER),
                        );
                      return (
                        <Capped
                          key={ownerKey(o)}
                          limit={GROUP_LIMIT}
                          header={<OwnerLabel owner={o} />}
                          items={owned.map((task, index) => (
                            <TaskCard
                              key={taskKey(task.target)}
                              task={task}
                              now={now}
                              showProject={manyProjects}
                              next={index === 0 && queue !== undefined}
                            />
                          ))}
                        />
                      );
                    })
                ) : (
                  <Capped
                    limit={COLUMN_LIMIT}
                    items={columnTasks.map((task) => (
                      <TaskCard
                        key={taskKey(task.target)}
                        task={task}
                        now={now}
                        showProject={manyProjects}
                        showOwner={owner === "all"}
                      />
                    ))}
                  />
                )}
              </section>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function WhatsHappening({ projects }: { readonly projects: WorkSnapshot["projects"] }) {
  return (
    <section aria-label="What’s happening" className="flex flex-col gap-2">
      {projects.map((project) => (
        <p key={scopeKey(project)} className="text-sm text-foreground">
          <span className="font-medium">{project.name}:</span>{" "}
          {project.latestSummary?.text ?? "No update yet."}
        </p>
      ))}
    </section>
  );
}

function Capped({
  header,
  items,
  limit,
}: {
  readonly header?: ReactNode;
  readonly items: ReadonlyArray<ReactNode>;
  readonly limit: number;
}) {
  const [open, setOpen] = useState(false);
  const hidden = open ? 0 : Math.max(0, items.length - limit);
  return (
    <div className="flex flex-col gap-1.5">
      {header}
      {hidden ? items.slice(0, limit) : items}
      {hidden ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="h-8 rounded-lg px-3 text-left text-xs font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          Show {hidden} more
        </button>
      ) : null}
    </div>
  );
}

function OwnerLabel({ owner }: { readonly owner: WorkOwner }) {
  return (
    <h3 className="flex min-w-0 items-center gap-1.5 px-1 pt-1 text-xs font-medium text-foreground/80">
      <TeamCharacter id={owner.id} name={owner.name} size={20} />
      <span className="min-w-0 truncate">{owner.name}</span>
    </h3>
  );
}

function TaskCard({
  task,
  now,
  next = false,
  showOwner = false,
  showProject = false,
}: {
  readonly task: WorkTask;
  readonly now: number;
  readonly next?: boolean;
  readonly showOwner?: boolean;
  readonly showProject?: boolean;
}) {
  const dependencies = task.dependencies.filter(
    (dep): dep is Extract<WorkDependency, { kind: "task" }> =>
      dep.kind === "task" && dep.state !== "done",
  );
  const dependency = dependencies[0];
  const dependencyLabel = dependency
    ? `${dependency.ownerName}: ${dependency.title}${dependencies.length > 1 ? ` and ${dependencies.length - 1} more` : ""}`
    : null;
  const waitingOn =
    task.state !== "waiting"
      ? null
      : task.waitingOn === "you"
        ? "you"
        : task.waitingOn && task.waitingOn !== "its follow-up tasks"
          ? task.waitingOn
          : (dependencyLabel ?? task.waitReason ?? "follow-up work");
  const waitingSince = task.updatedAt ? formatWhen(task.updatedAt, now) : "";
  const updatedAt = task.updatedAt ? Date.parse(task.updatedAt) : Number.NaN;
  const staleWait =
    waitingOn !== null && Number.isFinite(updatedAt) && now - updatedAt >= STALE_WAIT_MS;
  const blockedBy = task.dependencies.find(
    (dep) => dep.kind === "unavailable" || dep.state !== "done",
  );
  const failed = task.state === "failed" || task.state === "cancelled";
  const done = task.state === "done";
  const chip = blockedBy ? (
    <Badge
      variant={blockedBy.kind === "task" && blockedBy.state === "failed" ? "error" : "secondary"}
      size="sm"
      className="max-w-full shrink truncate"
    >
      Waiting on
      {blockedBy.kind === "task"
        ? ` ${blockedBy.ownerName}: ${blockedBy.title}`
        : ` ${blockedBy.reason}`}
    </Badge>
  ) : null;
  const summary = humanizeStamps(task.summary?.trim() || task.title, now);
  const detail = [task.result, task.waitReason, task.answerSummary]
    .filter((text): text is string => Boolean(text))
    .map((text) => humanizeStamps(text, now))
    .join("\n");
  return (
    <details
      className={cn(
        "min-w-0 rounded-lg border border-border bg-card px-2.5 py-2 text-card-foreground",
      )}
    >
      <summary className="cursor-pointer list-none outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <span className="line-clamp-2 break-words text-[13px] font-medium leading-5">
          {summary}
        </span>
        {waitingOn ? (
          <span className="block whitespace-normal break-words text-xs text-amber-700 dark:text-amber-400">
            Waiting on {waitingOn}
            {waitingSince
              ? // "since Just now" and "since 5m ago" read badly; relative times follow a dot.
                now - updatedAt < 60 * 60 * 1000
                ? ` · ${waitingSince}`
                : ` since ${waitingSince}`
              : ""}
            {staleWait ? " · needs a check" : ""}
          </span>
        ) : null}
      </summary>
      <div className="mt-2 flex min-w-0 flex-col gap-1.5 border-t border-border pt-2">
        <div className="flex min-w-0 items-start gap-2">
          {showOwner ? <TeamCharacter id={task.owner.id} name={task.owner.name} size={20} /> : null}
          {done ? (
            <CircleCheckBigIcon
              aria-label="Done"
              className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
            />
          ) : null}
          <span className="min-w-0 flex-1 text-[13px] font-medium leading-5">{task.title}</span>
        </div>
        {next || chip || failed || showProject ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {next ? (
              <Badge variant="secondary" size="sm" className="shrink-0">
                Next
              </Badge>
            ) : null}
            {chip}
            {failed ? (
              <Badge
                variant={task.state === "failed" ? "error" : "secondary"}
                size="sm"
                className="shrink-0"
              >
                {task.state === "failed" ? "Failed" : "Cancelled"}
              </Badge>
            ) : null}
            {showProject ? (
              <span className="min-w-0 truncate text-xs text-muted-foreground">
                {task.projectName}
              </span>
            ) : null}
          </div>
        ) : null}
        {detail ? (
          <p className="whitespace-pre-wrap text-xs text-muted-foreground">{detail}</p>
        ) : null}
        {task.threadId ? (
          <Link
            to="/$environmentId/$threadId"
            params={{ environmentId: task.target.environmentId, threadId: task.threadId }}
            className="w-fit text-xs font-medium text-primary underline-offset-2 hover:underline"
          >
            Open chat
          </Link>
        ) : null}
      </div>
    </details>
  );
}
