import {
  workflowMergeLabel,
  workflowPassLabel,
  workflowStepLabel,
  workflowWarningsWithKeys,
} from "@t3tools/contracts";
import type {
  TurnlessIssueEvent,
  TurnlessIssueReadResult,
  TurnlessIssueRow,
  TurnlessItemStage,
  TurnlessItemTimelineEntry,
  TurnlessItemWork,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useEffect, useState, type ReactNode } from "react";
import ChatMarkdown from "../../components/ChatMarkdown";
import { Input } from "../../components/ui/input";
import { Skeleton } from "../../components/ui/skeleton";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { seatFirstSite } from "./Browser.logic";
import { useSidebarBrowser } from "./BrowserFeed";
import { useCompanyScope } from "./CompanyScope";
import { GlobeLink } from "./GlobeLink";
import { ownerLabel, stageLabel, type IssueGroup } from "./issue-model";
import { useIssueList, type IssueListRead, type IssueState } from "./IssueFeed";
import { PageEmpty, StaleLine, TurnlessPage } from "./TurnlessPage";
import { formatWhen } from "./time";

type ListRead = IssueListRead;
type Detail = Extract<TurnlessIssueReadResult, { status: "ready" }>["issue"];

export function IssuesPage() {
  const [state, setState] = useState<IssueState>("open");
  const [search, setSearch] = useState("");
  const list = useIssueList(state, search);
  return (
    <TurnlessPage title="Issues">
      <IssueListView
        list={list}
        state={state}
        search={search}
        onState={setState}
        onSearch={setSearch}
        onRefresh={list.refresh}
      />
    </TurnlessPage>
  );
}

export function IssueListView({
  list,
  state,
  search,
  onState,
  onSearch,
  onRefresh,
  now = Date.now(),
}: {
  list: ListRead;
  state: IssueState;
  search: string;
  onState: (state: IssueState) => void;
  onSearch: (search: string) => void;
  onRefresh: () => void;
  now?: number;
}) {
  const groups = list.groups ?? [{ key: "none", outcome: null, issues: [...list.issues] }];
  // An active outcome with nothing open still shows on the plain Open tab: it
  // says nothing is moving it.
  const shown = groups.filter(
    (group) =>
      group.issues.length > 0 ||
      (group.outcome?.state === "active" && state === "open" && !search.trim()),
  );
  return (
    <>
      <div className="flex items-center gap-3">
        <div role="tablist" className="flex gap-1 text-sm">
          {(["open", "closed"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={state === tab}
              onClick={() => onState(tab)}
              className={`rounded-md px-2.5 py-1 ${state === tab ? "bg-accent font-medium" : "text-muted-foreground hover:bg-accent/60"}`}
            >
              {tab === "open" ? "Open" : "Closed"}{" "}
              <span className="tabular-nums text-muted-foreground">
                {tab === "open" ? list.open : list.closed}
              </span>
            </button>
          ))}
        </div>
        <Input
          className="ml-auto max-w-56"
          size="sm"
          placeholder="Search issues"
          aria-label="Search issues"
          value={search}
          onChange={(event) => onSearch(event.currentTarget.value)}
        />
      </div>
      {list.status === "unavailable" && (
        <StaleLine updatedAt={null} now={now} onRefresh={onRefresh}>
          Issues may be out of date
        </StaleLine>
      )}
      {list.status === "loading" &&
        list.issues.length === 0 &&
        [1, 2, 3].map((n) => <Skeleton key={n} className="h-12 w-full" />)}
      {list.status === "ready" && list.issues.length === 0 && (
        <PageEmpty
          title={
            search.trim()
              ? "No matching issues"
              : state === "open"
                ? "No open issues"
                : "No closed issues"
          }
          description={
            state === "open" && !search.trim()
              ? "Agents open issues here; the lead assigns each one to an owner."
              : undefined
          }
        />
      )}
      {groups.some((group) => group.outcome !== null) ? (
        shown.map((group) => (
          <section key={group.key} className="flex flex-col gap-2" aria-label={groupLabel(group)}>
            <OutcomeHeader group={group} />
            {group.issues.length > 0 ? (
              <IssueRows issues={group.issues} state={state} now={now} />
            ) : (
              <p className="px-1 text-xs text-muted-foreground">No open items move this yet.</p>
            )}
          </section>
        ))
      ) : list.issues.length > 0 ? (
        <IssueRows issues={list.issues} state={state} now={now} />
      ) : null}
    </>
  );
}

const groupLabel = (group: IssueGroup) =>
  group.outcome ? `Outcome: ${group.outcome.title}` : "No outcome";

function OutcomeHeader({ group }: { group: IssueGroup }) {
  const outcome = group.outcome;
  if (!outcome)
    return <h2 className="px-1 text-sm font-medium text-muted-foreground">No outcome</h2>;
  return (
    <header className="flex flex-col gap-0.5 px-1">
      <h2 className="flex flex-wrap items-baseline gap-2 text-sm font-semibold">
        {outcome.title}
        {outcome.state !== "active" && (
          <span className="rounded-full bg-muted px-1.5 text-xs font-normal text-muted-foreground">
            {outcome.state === "achieved" ? "Achieved" : "Dropped"}
          </span>
        )}
      </h2>
      <p className="text-xs text-muted-foreground">
        {outcome.measure} · {outcome.ownerName ?? "No owner"} · {outcome.open} open ·{" "}
        {outcome.closed} closed
      </p>
    </header>
  );
}

function IssueRows({
  issues,
  state,
  now,
}: {
  issues: readonly TurnlessIssueRow[];
  state: IssueState;
  now: number;
}) {
  const browser = useSidebarBrowser();
  return (
    <ul className="overflow-hidden rounded-lg border bg-card">
      {issues.map((issue) => {
        // A globe when the issue's owner holds an open page: it opens the live view.
        const site = issue.owner ? seatFirstSite(browser, issue.owner) : null;
        return (
          <li key={issue.id} className="flex items-center border-b border-border/60 last:border-0">
            <Link
              to="/issues/$number"
              params={{ number: String(issue.number) }}
              className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 hover:bg-accent"
            >
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                #{issue.number}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{issue.title}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {ownerLabel(issue)} · opened by {issue.openerName} ·{" "}
                  {state === "closed" ? "closed" : "updated"}{" "}
                  {formatWhen(state === "closed" ? issue.closedAt : issue.updatedAt, now)}
                </span>
                {issue.step && (
                  <span className="block text-xs text-muted-foreground">
                    {workflowStepLabel(issue.step)}
                  </span>
                )}
                <WorkflowWarnings issue={issue} />
              </span>
              {!issue.step && issue.stage !== undefined && issue.stage !== "closed" && (
                <span
                  className={`shrink-0 rounded-full px-1.5 text-xs ${STAGE_TONE[issue.stage]}`}
                  aria-label={`Stage ${stageLabel(issue.stage)}`}
                >
                  {stageLabel(issue.stage)}
                  {issue.openWork ? ` · ${issue.openWork}` : ""}
                </span>
              )}
              {issue.rank !== null && state === "open" && (
                <span
                  className="shrink-0 rounded-full bg-muted px-1.5 text-xs tabular-nums text-muted-foreground"
                  aria-label={`Rank ${issue.rank}`}
                >
                  {issue.rank}
                </span>
              )}
              <span
                className="w-8 shrink-0 text-right text-xs tabular-nums text-muted-foreground"
                aria-label={`${issue.comments} comments`}
              >
                {issue.comments > 0 ? `💬 ${issue.comments}` : ""}
              </span>
            </Link>
            {site && issue.owner ? <GlobeLink seat={issue.owner} site={site} /> : null}
          </li>
        );
      })}
    </ul>
  );
}

const STAGE_TONE: Record<TurnlessItemStage, string> = {
  new: "bg-muted text-muted-foreground",
  assigned: "bg-muted text-foreground",
  working: "bg-sky-500/15 text-sky-700 dark:text-sky-400",
  waiting: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  closed: "bg-violet-500/15 text-violet-700 dark:text-violet-400",
};

/** One issue, read-only: the first project whose Board has it. */
export function IssueDetail({ number }: { number: string }) {
  const environmentId = usePrimaryEnvironmentId();
  const company = useCompanyScope();
  const projectKey = JSON.stringify(company?.current?.projectIds ?? []);
  const read = useAtomCommand(turnlessHumanEnvironment.issueRead, { reportFailure: false });
  const [issue, setIssue] = useState<Detail | null | "loading">("loading");
  useEffect(() => {
    const projectIds = JSON.parse(projectKey) as string[];
    if (!environmentId || projectIds.length === 0) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      let found: Detail | null = null;
      for (const projectId of projectIds) {
        const result = await read({ environmentId, input: { projectId, issue: number } });
        if (result._tag === "Success" && result.value.status === "ready") {
          found = result.value.issue;
          break;
        }
      }
      if (!live) return;
      setIssue(found);
      timer = setTimeout(() => void load(), 10_000);
    };
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [environmentId, projectKey, read, number]);
  return (
    <TurnlessPage title={issue && issue !== "loading" ? `#${issue.number}` : "Issue"}>
      {issue === "loading" ? (
        <Skeleton className="h-24 w-full" />
      ) : issue === null ? (
        <PageEmpty title="This issue is unavailable" />
      ) : (
        <IssueDetailView
          issue={issue}
          renderBody={(text) => (
            <ChatMarkdown
              text={text}
              cwd={undefined}
              environmentId={environmentId ?? undefined}
              lineBreaks
            />
          )}
        />
      )}
    </TurnlessPage>
  );
}

const issueLink = (n: number) => (
  <Link to="/issues/$number" params={{ number: String(n) }} className="underline">
    #{n}
  </Link>
);

function EventLine({
  event,
  renderBody,
  now,
}: {
  event: TurnlessIssueEvent;
  renderBody: (text: string) => ReactNode;
  now: number;
}) {
  const when = <span className="text-muted-foreground"> · {formatWhen(event.createdAt, now)}</span>;
  if (event.kind === "comment" || event.kind === "close")
    return (
      <li className="rounded-lg border bg-card">
        <div className="border-b border-border/60 px-4 py-2 text-xs">
          <span className="font-medium">{event.actorName}</span>
          {event.kind === "close" ? (
            <>
              {" "}
              closed this
              {event.duplicateOf !== undefined && (
                <> as a duplicate of {issueLink(event.duplicateOf)}</>
              )}
            </>
          ) : (
            " commented"
          )}
          {when}
        </div>
        <div className="px-4 py-3 text-sm">{renderBody(event.body)}</div>
      </li>
    );
  return (
    <li className="px-4 text-xs text-muted-foreground">
      <span className="font-medium text-foreground">{event.actorName}</span>{" "}
      {event.kind === "reopen" ? (
        "reopened this"
      ) : event.kind === "duplicate" && event.duplicate !== undefined ? (
        <>marked {issueLink(event.duplicate)} as a duplicate of this</>
      ) : (
        event.body
      )}
      {when}
      {event.kind === "reopen" && event.body ? <p className="mt-1">{event.body}</p> : null}
    </li>
  );
}

export function IssueDetailView({
  issue,
  renderBody,
  now = Date.now(),
}: {
  issue: Detail;
  renderBody: (text: string) => ReactNode;
  now?: number;
}) {
  return (
    <article className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold">
          {issue.title} <span className="font-normal text-muted-foreground">#{issue.number}</span>
        </h1>
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span
            className={`rounded-full px-2 py-0.5 font-medium ${issue.state === "open" ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400" : "bg-violet-500/15 text-violet-700 dark:text-violet-400"}`}
          >
            {issue.state === "open" ? "Open" : "Closed"}
          </span>
          <span>
            opened by {issue.openerName} · owner {ownerLabel(issue)}
            {issue.rank !== null && issue.state === "open" ? ` · rank ${issue.rank}` : ""}
          </span>
          {issue.duplicateOf !== null && <span>· duplicate of {issueLink(issue.duplicateOf)}</span>}
          {issue.duplicates.length > 0 && (
            <span>
              · duplicates:{" "}
              {issue.duplicates.map((n, i) => (
                <span key={n}>
                  {i > 0 ? ", " : ""}
                  {issueLink(n)}
                </span>
              ))}
            </span>
          )}
        </p>
      </header>
      {issue.workflow && issue.step && (
        <section aria-label="Workflow" className="space-y-3 rounded-lg border bg-card p-4">
          <div className="text-sm font-medium">
            {issue.workflow.name} · version {issue.workflow.version}
          </div>
          {issue.publication && (
            <a
              className="text-sm text-primary underline"
              href={issue.publication.url}
              target="_blank"
              rel="noreferrer"
            >
              GitHub issue #{issue.publication.number}
            </a>
          )}
          <ol
            aria-label="Workflow steps"
            className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-7"
          >
            {issue.steps?.map((step) => (
              <li
                key={step.index}
                aria-current={step.index === issue.step?.index ? "step" : undefined}
                className="border-t-2 border-border pt-2 text-xs aria-[current=step]:border-primary"
              >
                <div className="font-semibold">
                  {step.index}. {step.name}
                </div>
                <div
                  className={
                    step.passed ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"
                  }
                >
                  {workflowPassLabel(step.passed) ?? step.waitsOn}
                </div>
              </li>
            ))}
          </ol>
          <p className="text-sm font-medium">{workflowStepLabel(issue.step)}</p>
          <p className="text-sm">{issue.step.reason ?? issue.step.movesWhen}</p>
          {issue.step.phase === "waiting" && (
            <p className="text-xs text-muted-foreground">
              Later work is held at step {issue.step.index}.
            </p>
          )}
          {issue.step.merge && (
            <div className="text-sm">
              <p aria-description={issue.step.merge.revision}>
                {workflowMergeLabel(issue.step.merge)}
              </p>
              {issue.step.merge.reason && (
                <p className="text-red-700 dark:text-red-400">{issue.step.merge.reason}</p>
              )}
            </div>
          )}
          <WorkflowWarnings issue={issue} />
        </section>
      )}
      <ItemFields issue={issue} />
      <section className="rounded-lg border bg-card">
        <div className="border-b border-border/60 px-4 py-2 text-xs">
          <span className="font-medium">{issue.openerName}</span> opened this
          <span className="text-muted-foreground"> · {formatWhen(issue.openedAt, now)}</span>
        </div>
        <div className="px-4 py-3 text-sm">{renderBody(issue.body)}</div>
      </section>
      {issue.work !== undefined && issue.work.length > 0 && <WorkList work={issue.work} />}
      <ol className="flex flex-col gap-3" aria-label="Timeline">
        {issue.timeline === undefined
          ? issue.events.map((event) => (
              <EventLine key={event.id} event={event} renderBody={renderBody} now={now} />
            ))
          : storyLines(issue.timeline, issue.events).map((line) =>
              line.event ? (
                <EventLine
                  key={line.key}
                  event={line.event}
                  renderBody={renderBody}
                  now={now}
                />
              ) : (
                <li key={line.key} className="px-4 text-xs text-muted-foreground">
                  {line.entry.actorName && (
                    <span className="font-medium text-foreground">{line.entry.actorName}</span>
                  )}{" "}
                  {line.entry.text}
                  <span> · {formatWhen(line.entry.at, now)}</span>
                </li>
              ),
            )}
      </ol>
    </article>
  );
}

/**
 * The timeline in order. Comments and closes show their full text from the
 * events; every other line (assignments, updates, linked work) is one line.
 * "opened" is the body card above.
 */
function storyLines(
  timeline: readonly TurnlessItemTimelineEntry[],
  events: readonly TurnlessIssueEvent[],
) {
  const byId = new Map(events.map((event) => [event.id, event]));
  return timeline
    .filter((entry) => entry.kind !== "opened")
    .map((entry, index) => {
      const event = entry.ref === undefined ? undefined : byId.get(entry.ref);
      return {
        key: `${entry.ref ?? entry.kind}:${entry.kind}:${index}`,
        entry,
        event: event && event.kind !== "assign" ? event : undefined,
      };
    });
}

function ItemFields({ issue }: { issue: Detail }) {
  const rows: Array<[string, string]> = [];
  if (issue.outcomeTitle) rows.push(["Outcome", issue.outcomeTitle]);
  if (issue.wanted) rows.push(["Wanted", issue.wanted]);
  if (issue.doneMeans) rows.push(["Done means", issue.doneMeans]);
  if (issue.method) rows.push(["Method", `${issue.method.name} ${issue.method.version}`]);
  if (issue.proof) rows.push(["Proof", issue.proof]);
  if (rows.length === 0) return null;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-lg border bg-card px-4 py-3 text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="whitespace-pre-wrap">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

const WORK_KIND: Record<string, string> = {
  task: "Task",
  todo: "To-do",
  run: "Agent run",
  job: "Job",
};

function WorkList({ work }: { work: readonly TurnlessItemWork[] }) {
  return (
    <section className="rounded-lg border bg-card" aria-label="Work">
      <h2 className="border-b border-border/60 px-4 py-2 text-xs font-medium">Work</h2>
      <ul>
        {work.map((item) => (
          <li
            key={`${item.kind}:${item.ref}`}
            className="flex items-baseline gap-2 border-b border-border/60 px-4 py-2 text-sm last:border-0"
          >
            <span className="shrink-0 text-xs text-muted-foreground">
              {WORK_KIND[item.kind] ?? item.kind}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate">{item.title}</span>
              {item.output && (
                <span className="block whitespace-pre-wrap text-xs text-muted-foreground">
                  {item.output}
                </span>
              )}
              {item.evidence && item.evidence.length > 0 && (
                <span className="block whitespace-pre-wrap text-xs text-muted-foreground">
                  {item.evidence.map((line) => `• ${line}`).join("\n")}
                </span>
              )}
              {(item.result || item.answer) && (
                <span className="block truncate text-xs text-muted-foreground">
                  {item.answer ? `Answer: ${item.answer}` : item.result}
                </span>
              )}
            </span>
            <span className="max-w-[50%] shrink-0 wrap-anywhere text-right text-xs text-muted-foreground">
              {item.ownerName ? `${item.ownerName} · ${item.hold ?? item.state}` : item.state}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function WorkflowWarnings({ issue }: { issue: { readonly workflowWarnings?: readonly string[] } }) {
  return workflowWarningsWithKeys(issue.workflowWarnings)?.map(({ key, warning }) => (
    <span key={key} className="block text-xs font-medium text-red-700 dark:text-red-400">
      {warning}
    </span>
  ));
}
