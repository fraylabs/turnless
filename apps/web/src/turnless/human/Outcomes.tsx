import { useCompanyScope } from "./CompanyScope";
import { Link } from "@tanstack/react-router";
import { ChevronRightIcon, CircleXIcon, BanIcon, CircleCheckBigIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Skeleton } from "~/components/ui/skeleton";
import { Filter } from "./Filter";
import { dismissFirstPickDone } from "./firstRunQuiet";
import { FIRST_NEXT_TASK_ID } from "./snapshotAdapter";
import { groupedOutcomes, outcomeDigest, sortedOutcomes } from "./outcome-model";
import type { HumanOutcome, OutcomeReadState } from "./outcome-ports";
import { HumanText } from "./HumanText";
import { ChatIconLink } from "./InboxCard";
import { TeamCharacter } from "./TeamCharacter";
import { formatDay, formatWhen } from "./time";
import { PageEmpty, PageNotice, PageToolbar, StaleLine } from "./TurnlessPage";

export interface OutcomesProps {
  readonly read: OutcomeReadState;
  readonly now: number;
  readonly timeZone: string;
  readonly onRefresh: () => void;
  readonly attention?: {
    readonly stuck: number | null;
    readonly needsYou: number | null;
    readonly stale: boolean;
  };
}

/** "1 needs you", "2 need you": the same words as the Inbox. */
export const needYou = (count: number) => `${count} ${count === 1 ? "needs" : "need"} you`;

const unreadable = (snapshot: { projects: ReadonlyArray<unknown> }) =>
  snapshot.projects.length > 1 ? "some projects" : "your project";

const key = (scope: { environmentId: string; projectId: string }) =>
  JSON.stringify([scope.environmentId, scope.projectId]);

/** Consecutive results with the same title and owner, shown as one row with a count. */
function runsOf(outcomes: ReadonlyArray<HumanOutcome>): HumanOutcome[][] {
  const runs: HumanOutcome[][] = [];
  for (const outcome of outcomes) {
    const last = runs.at(-1);
    if (last && last[0]!.title === outcome.title && last[0]!.owner === outcome.owner)
      last.push(outcome);
    else runs.push([outcome]);
  }
  return runs;
}

/**
 * Finished work, newest first, one line of result each. A finished task is not a
 * release: nothing here says "shipped" unless its result does. Checks and evidence
 * appear only when they were recorded.
 */
export function Outcomes({ read, now, timeZone, onRefresh, attention }: OutcomesProps) {
  const companyScope = useCompanyScope();
  const company = companyScope?.current;
  const teamOf = (entry: HumanOutcome) =>
    company?.teams.find((t) => entry.ownerThreadId && t.threadIds.includes(entry.ownerThreadId));
  const [project, setProject] = useState("all");
  const snapshot =
    read.status === "ready"
      ? read.snapshot
      : read.status === "unavailable"
        ? read.previous
        : undefined;
  const stale = read.status !== "ready" || snapshot?.freshness === "stale";
  // Once the first pick has finished, its Outcome lives here; the Inbox lets it go.
  const firstPickDoneAt =
    snapshot?.outcomes.find((entry) => entry.id === FIRST_NEXT_TASK_ID)?.completedAt ?? null;
  useEffect(() => {
    if (firstPickDoneAt) dismissFirstPickDone(firstPickDoneAt);
  }, [firstPickDoneAt]);
  const outcomes = sortedOutcomes(snapshot?.outcomes ?? []).filter(
    (entry) =>
      project === "all" || (company ? teamOf(entry)?.id === project : key(entry) === project),
  );
  const groups = groupedOutcomes(outcomes, timeZone);
  const digest = snapshot ? outcomeDigest({ ...snapshot, outcomes }, now, timeZone) : null;
  const manyProjects =
    project === "all" && (company ? company.teams.length : (snapshot?.projects.length ?? 0)) > 1;
  const projectName = (scope: { environmentId: string; projectId: string }) =>
    snapshot?.projects.find((entry) => key(entry) === key(scope))?.name ?? "";

  return (
    <section aria-label="Outcomes" className="flex flex-col gap-4">
      <PageToolbar>
        <Filter
          label={companyScope ? "Filter outcomes by team" : "Filter outcomes by project"}
          value={project}
          items={[
            { value: "all", label: companyScope ? "All teams" : "All projects" },
            ...(company
              ? company.teams.map((t) => ({ value: t.id, label: t.name }))
              : (snapshot?.projects ?? []).map((entry) => ({
                  value: key(entry),
                  label: entry.name,
                }))),
          ]}
          onChange={setProject}
        />
      </PageToolbar>
      {read.status === "unavailable" && !read.previous ? (
        <PageNotice onRefresh={onRefresh}>{read.reason}</PageNotice>
      ) : null}
      {snapshot && stale ? (
        <StaleLine updatedAt={snapshot.capturedAt} now={now} onRefresh={onRefresh}>
          Out of date. New results may be missing
        </StaleLine>
      ) : null}
      {read.status === "loading" ? (
        <div aria-label="Loading outcomes" className="flex flex-col gap-2">
          {[0, 1, 2].map((id) => (
            <Skeleton key={id} className="h-14 w-full rounded-lg" />
          ))}
        </div>
      ) : snapshot && digest ? (
        <>
          <p aria-label="Today" className="text-[13px] text-foreground/85 empty:hidden">
            {digest.finished > 0
              ? `${digest.finished} finished today`
              : outcomes.length > 0
                ? "Nothing finished yet today."
                : null}
            {digest.failed > 0 ? (
              <span className="text-red-700 dark:text-red-400"> · {digest.failed} failed</span>
            ) : null}
            {attention?.needsYou ? (
              <>
                {" · "}
                <Link
                  to="/inbox"
                  className="font-medium text-amber-700 hover:underline dark:text-amber-400"
                >
                  {needYou(attention.needsYou)} →
                </Link>
              </>
            ) : null}
            {attention?.stuck ? (
              <span className="text-red-700 dark:text-red-400"> · {attention.stuck} stuck</span>
            ) : null}
          </p>
          {!snapshot.coverage.complete ? (
            <StaleLine updatedAt={null} now={now} onRefresh={onRefresh}>
              {`Couldn’t load results from ${unreadable(snapshot)}`}
            </StaleLine>
          ) : null}
          <div aria-label="Finished tasks" className="flex flex-col gap-5">
            {groups.map((group) => (
              <section
                key={group.day}
                aria-label={`Outcomes on ${group.day}`}
                className="flex flex-col gap-2"
              >
                <h2 className="flex items-center gap-2 px-1 text-xs font-medium text-muted-foreground">
                  <time dateTime={group.day}>{formatDay(group.day, now)}</time>
                  <span aria-hidden className="h-px flex-1 bg-border" />
                </h2>
                <ul className="overflow-hidden rounded-lg border border-border bg-card">
                  {group.projects.flatMap((projectGroup) =>
                    runsOf(projectGroup.outcomes).map((run) => (
                      <OutcomeRow
                        key={JSON.stringify([run[0]!.environmentId, run[0]!.projectId, run[0]!.id])}
                        run={run}
                        now={now}
                        projectName={
                          manyProjects
                            ? company
                              ? (teamOf(run[0]!)?.name ?? null)
                              : projectName(projectGroup.scope)
                            : null
                        }
                      />
                    )),
                  )}
                </ul>
              </section>
            ))}
            {!outcomes.length ? (
              snapshot.coverage.complete && !stale ? (
                <PageEmpty
                  title="Nothing finished yet"
                  description="When an agent finishes something, you’ll see what it did here."
                />
              ) : (
                <PageEmpty
                  compact
                  title="Waiting for the latest update"
                  description="Outcomes appear here once your Mac has sent the latest results."
                />
              )
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}

function StateIcon({ state }: { readonly state: HumanOutcome["state"] }) {
  return state === "done" ? (
    <CircleCheckBigIcon className="size-4 text-emerald-600 dark:text-emerald-400" />
  ) : state === "failed" ? (
    <CircleXIcon className="size-4 text-red-600 dark:text-red-400" />
  ) : (
    <BanIcon className="size-4 text-muted-foreground" />
  );
}

function OutcomeRow({
  run,
  now,
  projectName,
}: {
  readonly run: ReadonlyArray<HumanOutcome>;
  readonly now: number;
  readonly projectName: string | null;
}) {
  const [open, setOpen] = useState(false);
  const entry = run[0]!;
  const ownerThread = entry.ownerThreadId ?? null;
  const repeated = run.length > 1;
  return (
    <li className="group/row flex gap-3 border-b border-border/60 px-4 py-3 last:border-b-0">
      <span aria-hidden className="mt-0.5 shrink-0">
        <StateIcon state={entry.state} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-start gap-2">
          <h4 className="min-w-0 flex-1 break-words text-sm font-medium">{entry.title}</h4>
          {ownerThread ? (
            <ChatIconLink environmentId={entry.environmentId} threadId={ownerThread} />
          ) : null}
          {entry.state !== "done" ? (
            <Badge variant={entry.state === "failed" ? "error" : "secondary"} size="sm">
              {entry.state === "failed" ? "Failed" : "Cancelled"}
            </Badge>
          ) : null}
        </div>
        {entry.result ? (
          <p className="line-clamp-2 break-words text-[13px] text-foreground/85">
            <HumanText text={entry.result} now={now} />
          </p>
        ) : null}
        {entry.answerSummary ? (
          <p className="text-xs text-muted-foreground">{entry.answerSummary}</p>
        ) : null}
        <p className="flex flex-wrap items-center text-xs text-muted-foreground">
          <TeamCharacter
            id={entry.ownerThreadId ?? null}
            name={entry.owner}
            size={20}
            className="-my-0.5 mr-1.5"
          />
          <span>{entry.owner}</span>
          {projectName ? <span className="mx-1.5">·</span> : null}
          {projectName ? <span>{projectName}</span> : null}
          <span className="mx-1.5">·</span>
          {repeated ? (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((value) => !value)}
              className="inline-flex items-center gap-0.5 rounded-sm font-medium outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              ran {run.length} times · last {formatWhen(entry.completedAt, now)}
              <ChevronRightIcon
                aria-hidden
                className={
                  open ? "size-3.5 rotate-90 transition-transform" : "size-3.5 transition-transform"
                }
              />
            </button>
          ) : (
            <time dateTime={entry.completedAt}>{formatWhen(entry.completedAt, now)}</time>
          )}
          {entry.verification ? (
            <Badge
              variant="success"
              size="sm"
              className="ml-1.5 h-auto whitespace-normal text-left"
            >
              Checked by {entry.verification.by} · {entry.verification.summary}
            </Badge>
          ) : null}
        </p>
        {entry.evidence.length ? (
          <div className="flex flex-wrap gap-1.5">
            {entry.evidence.map((link) => (
              <a
                key={JSON.stringify([link.url, link.label])}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="max-w-full truncate rounded-md border border-border px-1.5 py-0.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                {link.label}
              </a>
            ))}
          </div>
        ) : null}
        {repeated && open ? (
          <ol className="mt-1 flex flex-col gap-1 border-l border-border pl-3">
            {run.slice(1).map((earlier) => (
              <li key={earlier.id} className="text-xs text-muted-foreground">
                <time dateTime={earlier.completedAt} className="mr-1.5 tabular-nums">
                  {formatWhen(earlier.completedAt, now)}
                </time>
                {earlier.result ? <HumanText text={earlier.result} now={now} /> : null}
              </li>
            ))}
          </ol>
        ) : null}
      </div>
    </li>
  );
}
