import type { TurnlessMeetingTranscriptResult } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { toastManager } from "../../components/ui/toast";
import { Textarea } from "../../components/ui/textarea";
import { randomUUID } from "../../lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMeetingFeed } from "./MeetingFeed";
import { MeetingBody } from "./MeetingBody";
import { PageEmpty, PageNotice, TurnlessPage } from "./TurnlessPage";
import { formatDay, formatWhen, localDayKey } from "./time";
import { lineMetadata, startsRun, transcriptLines } from "@t3tools/client-runtime/meeting-lines";

type Transcript = Extract<TurnlessMeetingTranscriptResult, { status: "ready" }>;
export function MeetingChat({ id }: { id: string }) {
  const environmentId = usePrimaryEnvironmentId();
  const feed = useMeetingFeed();
  const room = feed.meetings.find((m) => m.id === id);
  const read = useAtomCommand(turnlessHumanEnvironment.meetingTranscript, { reportFailure: false });
  const mutate = useAtomCommand(turnlessHumanEnvironment.meetingMutate, { reportFailure: false });
  const [view, setView] = useState<Transcript | null>(null);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const attempt = useRef<{ body: string; id: string } | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const lastLine = useRef<string | null>(null);
  const [newLines, setNewLines] = useState(false);
  const readSequence = useRef(0);
  const reading = useRef(false);
  const load = useCallback(async () => {
    if (!environmentId || !room || reading.current) return;
    reading.current = true;
    const sequence = ++readSequence.current;
    try {
      const result = await read({
        environmentId,
        input: { projectId: room.project_id, meeting: id },
      });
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
  }, [environmentId, room?.project_id, id, read]);
  useEffect(() => {
    setView(null);
    void load();
    const timer = setInterval(() => void load(), 3000);
    return () => {
      clearInterval(timer);
      readSequence.current++;
      reading.current = false;
    };
  }, [load]);
  useEffect(() => {
    lastLine.current = null;
    nearBottom.current = true;
    setNewLines(false);
  }, [id]);
  useEffect(() => {
    const scroller = content.current?.closest<HTMLElement>(".overflow-y-auto");
    if (!scroller || !view) return;
    const onScroll = () => {
      nearBottom.current = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
      if (nearBottom.current) setNewLines(false);
    };
    scroller.addEventListener("scroll", onScroll);
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [id, Boolean(view)]);
  useEffect(() => {
    const latest = view?.lines.at(-1)?.message_id;
    const scroller = content.current?.closest<HTMLElement>(".overflow-y-auto");
    if (!latest || !scroller || latest === lastLine.current) return;
    const initial = lastLine.current === null;
    lastLine.current = latest;
    if (initial || nearBottom.current)
      requestAnimationFrame(() => scroller.scrollTo({ top: scroller.scrollHeight }));
    else setNewLines(true);
  }, [view]);
  const jumpToLatest = () => {
    const scroller = content.current?.closest<HTMLElement>(".overflow-y-auto");
    nearBottom.current = true;
    setNewLines(false);
    scroller?.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
  };
  const perform = async (
    input:
      | { action: "say"; body: string; mutationId: string }
      | { action: "close"; mutationId: string }
      | { action: "decision"; line: string; mutationId: string },
  ) => {
    if (!environmentId || !room || busy) return false;
    setBusy(true);
    if (input.action === "decision") setRecording(input.line);
    setActionError("");
    const result = await mutate({
      environmentId,
      input: { ...input, projectId: room.project_id, meeting: id },
    });
    setBusy(false);
    setRecording(null);
    if (result._tag !== "Success" || result.value.status !== "accepted") {
      setActionError("Couldn't complete that action. Try again.");
      return false;
    }
    if (input.action === "decision" && result.value.decisionId)
      toastManager.add({ type: "success", title: `Decision ${result.value.decisionId} recorded` });
    if (input.action === "close") toastManager.add({ type: "success", title: "Meeting closed" });
    await load();
    feed.refresh();
    return true;
  };
  const send = async () => {
    if (!body.trim() || busy) return;
    const sentBody = body;
    if (attempt.current?.body !== body) attempt.current = { body, id: randomUUID() };
    if (await perform({ action: "say", body, mutationId: attempt.current.id })) {
      setBody((current) => (current === sentBody ? "" : current));
      setFailed(false);
      attempt.current = null;
    } else setFailed(true);
  };
  const decisionLines = new Map(view?.decisions.map((d) => [d.line_id, d.decision_id]) ?? []);
  const members = new Map(view?.members.map((m) => [m.actor, m.display_name]) ?? []);
  const closed = view?.meeting.state === "closed";
  const lines = transcriptLines(view?.lines ?? []);
  return (
    <TurnlessPage
      title={view?.meeting.title ?? room?.title ?? "Meeting"}
      header={
        <>
          <Link to="/company" hash="meetings" className="ml-4 text-xs text-muted-foreground">
            Meetings
          </Link>
          {view && !closed && (
            <Button
              size="xs"
              variant="outline"
              className="ml-auto"
              disabled={busy}
              onClick={() => void perform({ action: "close", mutationId: randomUUID() })}
            >
              Close meeting
            </Button>
          )}
          {closed && <span className="ml-auto text-xs text-muted-foreground">Closed</span>}
        </>
      }
    >
      {error && <PageNotice onRefresh={() => void load()}>{error}</PageNotice>}
      {actionError && <PageNotice>{actionError}</PageNotice>}
      {!view && (feed.status === "loading" || (room && !error)) && <p>Loading meeting…</p>}
      {!view && feed.status === "unavailable" && (
        <PageEmpty title="Meetings unavailable" description="Try refreshing the meetings list." />
      )}
      {!view && feed.status === "ready" && !room && (
        <PageEmpty
          title="Meeting unavailable"
          description="This meeting isn't in the current company."
        />
      )}
      {view && (
        <div ref={content} className="flex max-w-[640px] flex-col gap-4">
          <div className="border-b pb-4">
            <h1 className="text-lg font-semibold">{view.meeting.title}</h1>
            <p className="text-xs text-muted-foreground">
              {view.members.map((m) => m.display_name).join(", ")} · started by{" "}
              {members.get(view.meeting.started_by) ?? "Unknown"},{" "}
              {formatWhen(view.meeting.started_at, Date.now())}
            </p>
          </div>
          {view.decisions.length > 0 && (
            <section>
              <h2 className="text-xs font-medium">Rules</h2>
              {view.decisions.map((d) => {
                const line = view.lines.find((l) => l.message_id === d.line_id);
                return (
                  <p key={d.decision_id} className="mt-1 text-[13px]">
                    <Link
                      to="/company"
                      search={{ decision: d.decision_id }}
                      className="text-emerald-600 underline"
                    >
                      {d.decision_id}
                    </Link>{" "}
                    {line?.body}
                  </p>
                );
              })}
            </section>
          )}
          <div>
            {lines.map((line, index) => {
              const system = lineMetadata(line).system;
              const previous = lines[index - 1];
              const newDay =
                !previous || localDayKey(line.created_at) !== localDayKey(previous.created_at);
              const run = newDay || startsRun(line, previous);
              const decision = decisionLines.get(line.message_id);
              return (
                <div key={line.message_id}>
                  {newDay && (
                    <p className="my-3 text-center text-[11px] text-muted-foreground">
                      {formatDay(line.created_at, Date.now())}
                    </p>
                  )}
                  <div
                    className={`group max-w-[62ch] rounded-md p-1 hover:bg-accent ${run ? "mt-3" : "mt-0.5"}`}
                  >
                    {system ? (
                      <p
                        className={`text-xs ${system === "decision" ? "text-emerald-600" : "text-muted-foreground"}`}
                      >
                        {system === "decision" ? "✓ " : ""}
                        {line.body}
                      </p>
                    ) : (
                      <>
                        {run && (
                          <p
                            className={`text-xs font-medium ${line.author === "human:desktop" ? "text-foreground" : "text-muted-foreground"}`}
                          >
                            {members.get(line.author) ?? "Unknown"}{" "}
                            <span className="font-normal text-muted-foreground">
                              {formatWhen(line.created_at, Date.now())}
                            </span>
                          </p>
                        )}
                        <MeetingBody body={line.body} />
                        {decision && (
                          <Link
                            to="/company"
                            search={{ decision }}
                            className="text-xs text-emerald-600 underline"
                          >
                            ✓ {decision}
                          </Link>
                        )}
                        {!closed && !decision && (
                          <Button
                            size="xs"
                            variant="ghost"
                            className="opacity-0 focus:opacity-100 group-hover:opacity-100"
                            disabled={busy}
                            onClick={() =>
                              void perform({
                                action: "decision",
                                line: line.message_id,
                                mutationId: randomUUID(),
                              })
                            }
                          >
                            {recording === line.message_id ? "Recording…" : "Record as decision"}
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {newLines && (
            <Button
              size="xs"
              variant="ghost"
              className="sticky bottom-20 self-center"
              onClick={jumpToLatest}
            >
              New lines ↓
            </Button>
          )}
          {closed ? (
            <p className="border-t pt-3 text-xs text-muted-foreground">
              Closed by {members.get(view.meeting.closed_by ?? "") ?? "Human"} ·{" "}
              {formatWhen(view.meeting.closed_at, Date.now())}. These are the minutes; nobody can
              add to them.
            </p>
          ) : (
            <div className="sticky bottom-0 border-t bg-background pt-3">
              <Textarea
                rows={1}
                maxLength={16000}
                value={body}
                onChange={(e) => {
                  setBody(e.target.value);
                  e.currentTarget.style.height = "auto";
                  e.currentTarget.style.height = `${Math.min(e.currentTarget.scrollHeight, 144)}px`;
                }}
                placeholder="Message the meeting"
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !error) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
              <div className="mt-2 flex items-center justify-between">
                <span className="text-xs text-muted-foreground">
                  {failed ? "Not sent" : "Enter to send · Shift+Enter for a new line"}
                </span>
                <Button
                  size="xs"
                  disabled={!body.trim() || busy || Boolean(error)}
                  onClick={() => void send()}
                >
                  {failed ? "Retry" : "Send"}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </TurnlessPage>
  );
}
