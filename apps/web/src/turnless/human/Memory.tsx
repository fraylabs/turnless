import { useCompanyScope } from "./CompanyScope";
import type {
  EnvironmentId,
  TurnlessMemoryAgentSections,
  TurnlessMemoryDecision,
  TurnlessMemorySearchResult,
} from "@t3tools/contracts";
import { Link, useSearch } from "@tanstack/react-router";
import {
  ChevronRightIcon,
  CopyIcon,
  GavelIcon,
  ListTodoIcon,
  MessageSquareIcon,
  SearchIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Input } from "../../components/ui/input";
import { Skeleton } from "../../components/ui/skeleton";
import { Switch } from "../../components/ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { ChatIconLink } from "./InboxCard";
import type { HumanAgent } from "./ports";
import { TeamCharacter } from "./TeamCharacter";
import { HumanText } from "./HumanText";
import { formatDay, formatWhen, humanizeStamps, localDayKey } from "./time";
import { PageEmpty, PageHint, PageNotice, PageToolbar } from "./TurnlessPage";

/**
 * The company's long memory, in the places it now lives: the rules everyone follows and
 * a search over everything written (both on the company page), and what one character
 * remembers (on that character's own page). Read-only; secrets are masked by the server.
 */

function DayHeading({ children }: { readonly children: ReactNode }) {
  return (
    <h2 className="flex items-center gap-2 px-1 text-xs font-medium text-muted-foreground">
      {children}
      <span aria-hidden className="h-px flex-1 bg-border" />
    </h2>
  );
}

function ListSkeleton() {
  return (
    <div role="status" aria-label="Loading" className="flex flex-col gap-2">
      {[0, 1, 2].map((id) => (
        <Skeleton key={id} className="h-14 w-full rounded-lg" />
      ))}
    </div>
  );
}

const Dot = () => (
  <span aria-hidden className="mx-1.5">
    ·
  </span>
);

/** "Rules the company follows": the same "You decided" records as before, under a new name. */
export function CompanyRules({
  environmentId,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly now: number;
}) {
  const read = useAtomCommand(turnlessHumanEnvironment.memoryDecisions, { reportFailure: false });
  const companyId = useCompanyScope()?.current?.id;
  const [showReplaced, setShowReplaced] = useState(false);
  const { decision } = useSearch({ from: "/_chat/company" });
  const [filter, setFilter] = useState(decision ?? "");
  useEffect(() => setFilter(decision ?? ""), [decision]);
  const [state, setState] = useState<
    | { readonly status: "loading" }
    | { readonly status: "failed" }
    | { readonly status: "ready"; readonly decisions: ReadonlyArray<TurnlessMemoryDecision> }
  >({ status: "loading" });
  useEffect(() => {
    let live = true;
    // Always read replaced ones too: a current decision can show what it updated.
    void read({
      environmentId,
      input: { includeSuperseded: true, ...(companyId ? { companyId } : {}) },
    }).then((result) => {
      if (!live) return;
      setState(
        result._tag === "Success"
          ? { status: "ready", decisions: result.value.decisions }
          : { status: "failed" },
      );
    });
    return () => {
      live = false;
    };
  }, [environmentId, read, companyId]);
  const byId = useMemo(
    () => new Map(state.status === "ready" ? state.decisions.map((d) => [d.id, d] as const) : []),
    [state],
  );
  const groups = useMemo(() => {
    if (state.status !== "ready") return [];
    const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const byDay = new Map<string, TurnlessMemoryDecision[]>();
    for (const decision of state.decisions) {
      if (!showReplaced && decision.supersededBy) continue;
      const haystack =
        `${decision.id} ${decision.byHuman ? "you" : decision.decidedBy} ${decision.text} ${decision.question ?? ""}`.toLowerCase();
      if (!words.every((word) => haystack.includes(word))) continue;
      const day = localDayKey(decision.decidedAt);
      byDay.set(day, [...(byDay.get(day) ?? []), decision]);
    }
    return [...byDay];
  }, [filter, showReplaced, state]);
  const current = state.status === "ready" ? state.decisions.filter((d) => !d.supersededBy) : [];
  const anyReplaced = state.status === "ready" && state.decisions.some((d) => d.supersededBy);
  return (
    <>
      <p className="text-[13px] text-foreground/85">
        Every agent reads the current rules before it starts work.
      </p>
      <PageToolbar>
        <div className="relative w-60">
          <Input
            size="sm"
            aria-label="Filter rules"
            placeholder="Filter rules"
            className="[&_input]:ps-7.5"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
        </div>
        {anyReplaced ? (
          <label className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
            <Switch size="sm" checked={showReplaced} onCheckedChange={setShowReplaced} />
            Show replaced rules
          </label>
        ) : null}
      </PageToolbar>
      {state.status === "loading" ? (
        <ListSkeleton />
      ) : state.status === "failed" ? (
        <PageNotice>The rules couldn’t be read. Try again in a moment.</PageNotice>
      ) : current.length === 0 && !showReplaced ? (
        <PageEmpty
          title="No rules yet"
          description="When you or a character makes a call, it’s saved here so the whole company remembers it."
        />
      ) : groups.length === 0 ? (
        <PageEmpty compact title={`No rules match “${filter.trim()}”`} />
      ) : (
        groups.map(([day, decisions]) => (
          <section key={day} aria-label={`Rules on ${day}`} className="flex flex-col gap-2">
            <DayHeading>{formatDay(day, now)}</DayHeading>
            <ol className="overflow-hidden rounded-lg border border-border bg-card">
              {decisions.map((decision) => (
                <DecisionRow
                  key={`${decision.scope}:${decision.id}`}
                  decision={decision}
                  earlier={decision.replaces ? (byId.get(decision.replaces) ?? null) : null}
                  now={now}
                />
              ))}
            </ol>
          </section>
        ))
      )}
    </>
  );
}

function Decider({ decision }: { readonly decision: TurnlessMemoryDecision }) {
  if (decision.byHuman)
    return decision.viaName ? (
      <span className="flex items-center gap-1.5">
        <TeamCharacter name={decision.viaName} size={20} />
        <span>
          {decision.viaName}, <span className="font-medium text-foreground/80">for you</span>
        </span>
      </span>
    ) : (
      <span className="font-medium text-foreground/80">You decided</span>
    );
  return (
    <span className="flex items-center gap-1.5">
      <TeamCharacter name={decision.decidedBy} size={20} />
      <span>{decision.decidedBy} decided</span>
    </span>
  );
}

function DecisionRow({
  decision,
  earlier,
  now,
}: {
  readonly decision: TurnlessMemoryDecision;
  readonly earlier: TurnlessMemoryDecision | null;
  readonly now: number;
}) {
  const [showEarlier, setShowEarlier] = useState(false);
  return (
    <li
      className={cn(
        "group/row flex flex-col gap-1.5 border-b border-border/60 px-4 py-3 last:border-b-0",
        decision.supersededBy && "opacity-60",
      )}
    >
      {decision.question && <p className="text-xs text-muted-foreground">{decision.question}</p>}
      <p
        className={cn(
          "whitespace-pre-wrap text-sm leading-relaxed",
          decision.supersededBy && "line-through decoration-muted-foreground/60",
        )}
      >
        {decision.text}
      </p>
      <div className="flex flex-wrap items-center text-xs text-muted-foreground">
        <Decider decision={decision} />
        <Dot />
        <Tooltip>
          <TooltipTrigger
            render={
              <time dateTime={decision.decidedAt}>{formatWhen(decision.decidedAt, now)}</time>
            }
          />
          <TooltipPopup side="top">
            {decision.id}
            {decision.source ? ` · from ${decision.source}` : ""}
          </TooltipPopup>
        </Tooltip>
        {decision.supersededBy ? (
          <>
            <Dot />
            <span>Replaced</span>
          </>
        ) : null}
        {earlier ? (
          <>
            <Dot />
            <button
              type="button"
              aria-expanded={showEarlier}
              onClick={() => setShowEarlier((value) => !value)}
              className="inline-flex items-center gap-0.5 rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              Updates an earlier decision
              <ChevronRightIcon
                aria-hidden
                className={cn("size-3.5 transition-transform", showEarlier && "rotate-90")}
              />
            </button>
          </>
        ) : null}
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={`Copy ID ${decision.id}`}
                onClick={() => void navigator.clipboard?.writeText(decision.id)}
                className="ml-auto inline-flex size-6 items-center justify-center rounded-md opacity-0 outline-none transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/row:opacity-100"
              />
            }
          >
            <CopyIcon aria-hidden className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="top">Copy ID</TooltipPopup>
        </Tooltip>
      </div>
      {earlier && showEarlier ? (
        <p className="border-l border-border pl-3 text-[13px] text-muted-foreground line-through decoration-muted-foreground/60">
          {earlier.text}
        </p>
      ) : null}
    </li>
  );
}

/** What one character remembers when it starts a new chat: the content of its own page. */
export function CharacterMemory({
  environmentId,
  agent,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly agent: HumanAgent;
  readonly now: number;
}) {
  const view = useAtomCommand(turnlessHumanEnvironment.memoryAgent, { reportFailure: false });
  // Keyed by character, so switching characters shows Loading without resetting state in the effect.
  const [shown, setShown] = useState<{
    readonly id: string;
    readonly text: string;
    readonly sections: TurnlessMemoryAgentSections | null;
  } | null>(null);
  const memory = shown?.id === agent.id ? shown : null;
  useEffect(() => {
    let live = true;
    void view({
      environmentId,
      input: { threadId: agent.id, projectId: agent.projectId },
    }).then((result) => {
      if (live)
        setShown({
          id: agent.id,
          text: result._tag === "Success" ? result.value.text : "",
          sections: result._tag === "Success" ? (result.value.sections ?? null) : null,
        });
    });
    return () => {
      live = false;
    };
  }, [agent, environmentId, view]);
  return (
    <section aria-label={`What ${agent.name} remembers`} className="flex min-w-0 flex-col gap-4">
      <h2 className="px-1 text-xs font-medium text-muted-foreground">
        What it remembers when it starts a new chat
      </h2>
      {memory === null ? (
        <Skeleton className="h-48 w-full rounded-lg" />
      ) : (
        <AgentMemory sections={memory.sections} text={memory.text} now={now} />
      )}
    </section>
  );
}

function MemorySection({
  title,
  children,
  action,
}: {
  readonly title: string;
  readonly children: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="flex items-center gap-2 px-1 text-xs font-medium text-muted-foreground">
        {title}
        {action ? <span className="ml-auto">{action}</span> : null}
      </h3>
      <ul className="overflow-hidden rounded-lg border border-border bg-card">{children}</ul>
    </section>
  );
}

function MemoryRow({ children }: { readonly children: ReactNode }) {
  return (
    <li className="flex min-w-0 flex-col gap-0.5 border-b border-border/60 px-4 py-2.5 text-[13px] last:border-b-0">
      {children}
    </li>
  );
}

function AgentMemory({
  sections,
  text,
  now,
}: {
  readonly sections: TurnlessMemoryAgentSections | null;
  readonly text: string;
  readonly now: number;
}) {
  const empty =
    !sections ||
    (!sections.working.length &&
      !sections.waiting.length &&
      !sections.queued.length &&
      !sections.handed.length &&
      !sections.finished.length &&
      !sections.answers.length &&
      !sections.decisions.length);
  return (
    <div className="flex flex-col gap-4">
      {empty ? (
        <PageEmpty
          compact
          title="Nothing remembered yet"
          description="Characters remember what they work on as they go. Give one an issue and its memory shows up here."
        />
      ) : null}
      {sections?.working.length || sections?.waiting.length ? (
        <MemorySection title="Working on">
          {[...sections.working, ...sections.waiting].map((task) => (
            <MemoryRow key={`${task.title}:${task.at}`}>
              <span className="font-medium">{task.title}</span>
              {task.waitingOn ? (
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  {task.waitingOn.human ? (
                    <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400">
                      <span aria-hidden className="size-1.5 rounded-full bg-amber-500" />
                      Waiting on you
                    </span>
                  ) : (
                    <>
                      Waiting on
                      <TeamCharacter
                        id={task.waitingOn.threadId}
                        name={task.waitingOn.name}
                        size={20}
                      />
                      {task.waitingOn.name}
                    </>
                  )}
                </span>
              ) : null}
            </MemoryRow>
          ))}
        </MemorySection>
      ) : null}
      {sections?.queued.length ? (
        <MemorySection title={`Queued (${sections.queued.length})`}>
          {sections.queued.map((task) => (
            <MemoryRow key={`${task.title}:${task.at}`}>
              <span>{task.title}</span>
            </MemoryRow>
          ))}
        </MemorySection>
      ) : null}
      {sections?.handed.length ? (
        <MemorySection
          title={`Handed to others (${sections.handed.reduce((sum, item) => sum + item.count, 0)})`}
        >
          {sections.handed.map((item) => (
            <MemoryRow key={`${item.title}:${item.owner.name}`}>
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate">{item.title}</span>
                {item.count > 1 ? (
                  <span className="shrink-0 text-xs text-muted-foreground">×{item.count}</span>
                ) : null}
                <span aria-hidden className="shrink-0 text-muted-foreground">
                  →
                </span>
                <TeamCharacter id={item.owner.threadId} name={item.owner.name} size={20} />
                <span className="shrink-0 text-xs text-muted-foreground">{item.owner.name}</span>
              </span>
            </MemoryRow>
          ))}
        </MemorySection>
      ) : null}
      {sections?.finished.length ? (
        <MemorySection title="Recently finished">
          {sections.finished.map((task) => (
            <MemoryRow key={`${task.title}:${task.at}`}>
              <span className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate font-medium">{task.title}</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {formatWhen(task.at, now)}
                </span>
              </span>
              <span className="line-clamp-1 text-xs text-muted-foreground">
                <HumanText text={task.result} now={now} />
              </span>
            </MemoryRow>
          ))}
        </MemorySection>
      ) : null}
      {sections?.answers.length ? (
        <MemorySection title="Your answers it remembers">
          {sections.answers.map((answer) => (
            <MemoryRow key={`${answer.title}:${answer.at}`}>
              <span className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                  {answer.title}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {formatWhen(answer.at, now)}
                </span>
              </span>
              <span>
                <HumanText text={answer.answer} now={now} />
              </span>
            </MemoryRow>
          ))}
        </MemorySection>
      ) : null}
      {sections?.decisions.length ? (
        <MemorySection
          title="Rules it follows"
          action={
            <Link
              to="/company"
              className="rounded-sm font-medium hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              All rules →
            </Link>
          }
        >
          {sections.decisions.map((decision) => (
            <MemoryRow key={decision.id}>
              <span>{decision.text}</span>
            </MemoryRow>
          ))}
        </MemorySection>
      ) : null}
      {text ? (
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center gap-1 px-1 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
            <ChevronRightIcon
              aria-hidden
              className="size-3.5 transition-transform group-open:rotate-90"
            />
            Show the exact text it reads
          </summary>
          <pre className="mt-2 whitespace-pre-wrap rounded-lg border border-border bg-muted/30 px-4 py-3 font-mono text-xs leading-relaxed">
            {text}
          </pre>
        </details>
      ) : null}
    </div>
  );
}

const STATE_LABEL: Record<string, string> = {
  queued: "Queued",
  working: "Working",
  waiting: "Waiting",
  done: "Done",
};

function Highlight({ text, query }: { readonly text: string; readonly query: string }) {
  const needle = query.trim().toLowerCase();
  if (!needle) return text;
  const at = text.toLowerCase().indexOf(needle);
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded-sm bg-amber-500/20 px-0.5 text-foreground">
        {text.slice(at, at + needle.length)}
      </mark>
      {text.slice(at + needle.length)}
    </>
  );
}

/** The company's search over tasks, messages and rules. `showRecent` lists the latest when the box is empty. */
export function CompanySearch({
  environmentId,
  now,
  showRecent = true,
}: {
  readonly environmentId: EnvironmentId;
  readonly now: number;
  readonly showRecent?: boolean;
}) {
  const search = useAtomCommand(turnlessHumanEnvironment.memorySearch, { reportFailure: false });
  const companyId = useCompanyScope()?.current?.id;
  const [query, setQuery] = useState("");
  const [state, setState] = useState<
    | { readonly status: "loading" }
    | { readonly status: "failed" }
    | {
        readonly status: "ready";
        readonly query: string;
        readonly results: ReadonlyArray<TurnlessMemorySearchResult>;
        readonly omitted: number;
      }
  >({ status: "loading" });
  const asked = useRef(0);
  useEffect(() => {
    const ticket = ++asked.current;
    const words = query.trim();
    const timer = setTimeout(
      () => {
        void search({
          environmentId,
          input: { query: words, ...(companyId ? { companyId } : {}) },
        }).then((result) => {
          if (ticket !== asked.current) return;
          setState(
            result._tag === "Success"
              ? {
                  status: "ready",
                  query: words,
                  results: words ? result.value.results : result.value.results.slice(0, 20),
                  omitted: words ? (result.value.omitted ?? 0) : 0,
                }
              : { status: "failed" },
          );
        });
      },
      words ? 250 : 0,
    );
    return () => clearTimeout(timer);
  }, [environmentId, query, search, companyId]);
  return (
    <>
      <div className="relative">
        <Input
          aria-label="Search the company’s history"
          placeholder="Search tasks, messages and rules"
          className="[&_input]:ps-9"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <SearchIcon
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
        />
      </div>
      {!showRecent && !query.trim() ? null : state.status === "loading" ? (
        <ListSkeleton />
      ) : state.status === "failed" ? (
        <PageNotice>The search couldn’t run. Try again in a moment.</PageNotice>
      ) : state.results.length === 0 ? (
        state.query ? (
          <PageEmpty
            compact
            title={`Nothing matches “${state.query}”. Try fewer or different words.`}
          />
        ) : (
          <PageEmpty
            title="Nothing here yet"
            description="Type words from a task, message or rule to find it. Anything the company writes shows up here."
          />
        )
      ) : (
        <section className="flex flex-col gap-2" aria-label={state.query ? "Results" : "Recent"}>
          {state.query ? null : <DayHeading>Recent</DayHeading>}
          <ol className="overflow-hidden rounded-lg border border-border bg-card">
            {state.results.map((result) => (
              <SearchRow
                key={`${result.kind}:${result.id}`}
                result={result}
                query={state.query}
                now={now}
                environmentId={environmentId}
              />
            ))}
          </ol>
          {state.omitted > 0 ? (
            <PageHint className="px-1">
              {state.omitted} older matches not shown. Add words to narrow the search.
            </PageHint>
          ) : null}
        </section>
      )}
    </>
  );
}

function SearchRow({
  result,
  query,
  now,
  environmentId,
}: {
  readonly result: TurnlessMemorySearchResult;
  readonly query: string;
  readonly now: number;
  readonly environmentId: EnvironmentId;
}) {
  const from = result.from ?? null;
  const to = result.to ?? null;
  const person = result.kind === "task" ? (to ?? from) : from;
  const glyph =
    result.kind === "decision" ? (
      <GavelIcon className="size-4" />
    ) : result.kind === "message" ? (
      <MessageSquareIcon className="size-4" />
    ) : (
      <ListTodoIcon className="size-4" />
    );
  const meta: ReactNode[] = [
    result.kind === "task" ? "Task" : result.kind === "message" ? "Message" : "Rule",
  ];
  if (result.state && STATE_LABEL[result.state]) meta.push(STATE_LABEL[result.state]);
  if (result.kind === "decision")
    meta.push(result.byHuman ? "You decided" : from ? `${from.name} decided` : "");
  else if (from && to && from.name !== to.name) meta.push(`${from.name} → ${to.name}`);
  else if (person) meta.push(person.name);
  meta.push(formatWhen(result.date, now));
  const title = result.title ?? result.text.split("\n")[0] ?? "";
  return (
    <li className="group/row flex min-w-0 gap-3 border-b border-border/60 px-4 py-2.5 last:border-b-0 hover:bg-accent/40">
      <span
        aria-hidden
        className="flex size-5 shrink-0 items-center justify-center text-muted-foreground"
      >
        {person?.threadId ? (
          <TeamCharacter id={person.threadId} name={person.name} size={20} fallback={glyph} />
        ) : (
          glyph
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-sm font-medium">
          <Highlight text={title} query={query} />
        </span>
        <span className="truncate text-xs text-muted-foreground">
          {meta.filter(Boolean).join(" · ")}
        </span>
        {result.snippet ? (
          <span className="line-clamp-2 text-xs text-foreground/75">
            <Highlight text={humanizeStamps(result.snippet, now)} query={query} />
          </span>
        ) : null}
      </div>
      {result.threadId ? (
        <ChatIconLink environmentId={environmentId} threadId={result.threadId} />
      ) : null}
    </li>
  );
}

/** The latest messages between characters and you. */
export function CompanyMessages({
  environmentId,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly now: number;
}) {
  const search = useAtomCommand(turnlessHumanEnvironment.memorySearch, { reportFailure: false });
  const company = useCompanyScope();
  const companyId = company?.current?.id;
  const directoryLoading = company?.loading && companyId === undefined;
  const directoryError = companyId === undefined ? company?.error : null;
  const scope = JSON.stringify([environmentId, companyId]);
  const [state, setState] = useState<{
    readonly scope: string;
    readonly failed: boolean;
    readonly latest: {
      readonly messages: ReadonlyArray<TurnlessMemorySearchResult>;
      readonly omitted: number;
    } | null;
  }>();
  useEffect(() => {
    if (directoryLoading || directoryError) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      const result = await search({
        environmentId,
        input: { query: "", kind: "message", ...(companyId ? { companyId } : {}) },
      });
      if (!live) return;
      setState((previous) =>
        result._tag === "Success"
          ? {
              scope,
              failed: false,
              latest: {
                messages: result.value.results.filter((entry) => entry.kind === "message"),
                omitted: result.value.omitted ?? 0,
              },
            }
          : { scope, failed: true, latest: previous?.scope === scope ? previous.latest : null },
      );
      timer = setTimeout(() => void refresh(), 30_000);
    };
    void refresh();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [environmentId, search, companyId, directoryLoading, directoryError, scope]);
  if (directoryError) return <PageNotice>{directoryError}</PageNotice>;
  if (!state || state.scope !== scope) return <ListSkeleton />;
  const failure = state.failed ? (
    <PageNotice>The messages couldn’t be read. Try again in a moment.</PageNotice>
  ) : null;
  const latest = state.latest;
  if (!latest) return failure;
  return (
    <>
      {failure}
      {latest.messages.length > 0 ? (
        <ol className="overflow-hidden rounded-lg border border-border bg-card">
          {latest.messages.map((result) => (
            <SearchRow
              key={`${result.kind}:${result.id}`}
              result={result}
              query=""
              now={now}
              environmentId={environmentId}
            />
          ))}
        </ol>
      ) : !state.failed && latest.omitted === 0 ? (
        <PageEmpty compact title="No messages yet" />
      ) : null}
      {latest.omitted > 0 && (
        <PageNotice>
          {latest.messages.length > 0
            ? "Older messages are available in Search."
            : "More messages may be available. Search to see older entries."}
        </PageNotice>
      )}
    </>
  );
}
