import { Link, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Skeleton } from "../../components/ui/skeleton";
import { randomUUID } from "../../lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMeetingFeed } from "./MeetingFeed";
import { useHumanFeed } from "./HumanFeed";
import { PageEmpty, StaleLine } from "./TurnlessPage";
import { formatDay, localDayKey } from "./time";

function listTime(iso: string) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  return localDayKey(iso) === localDayKey(new Date().toISOString())
    ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : formatDay(iso, Date.now());
}

/** Every meeting, on the company page: unread count on the heading, Start a meeting beside it. */
export function MeetingsSection() {
  const feed = useMeetingFeed();
  const [open, setOpen] = useState(false);
  const unread = feed.meetings.filter((room) => room.unread).length;
  return (
    <section id="meetings" aria-label="Meetings" className="flex scroll-mt-4 flex-col gap-3">
      <header className="flex items-center gap-2">
        <h2 className="text-sm font-semibold">Meetings</h2>
        {unread > 0 ? (
          <span
            aria-label={`${unread} unread ${unread === 1 ? "meeting" : "meetings"}`}
            className="rounded-full bg-muted px-1.5 text-xs tabular-nums text-muted-foreground"
          >
            {unread}
          </span>
        ) : null}
        <Button size="xs" variant="outline" className="ml-auto" onClick={() => setOpen(true)}>
          Start a meeting
        </Button>
      </header>
      {feed.status === "unavailable" && (
        <StaleLine updatedAt={null} now={Date.now()} onRefresh={feed.refresh}>
          Meetings may be out of date
        </StaleLine>
      )}
      {feed.status === "loading" && feed.meetings.length === 0 &&
        [1, 2, 3].map((n) => <Skeleton key={n} className="h-12 w-full" />)}
      {feed.status === "ready" && feed.meetings.length === 0 && (
        <PageEmpty
          title="No meetings yet"
          description="Start one when a question needs a few people at once."
        />
      )}
      {(["open", "closed"] as const).map((state) => {
        const meetings = feed.meetings.filter((m) => m.state === state);
        return meetings.length ? (
          <section key={state} className="flex flex-col gap-2">
            <h2 className="flex items-center gap-2 px-1 text-xs font-medium text-muted-foreground">
              {state === "open" ? "Open" : "Closed"}
              <span className="h-px flex-1 bg-border" />
            </h2>
            <ul className="overflow-hidden rounded-lg border bg-card">
              {meetings.map((room) => (
                <li key={room.id} className="border-b border-border/60 last:border-0">
                  <Link
                    to="/meetings/$id"
                    params={{ id: room.id }}
                    className="flex items-center gap-3 px-4 py-3 hover:bg-accent"
                  >
                    <span className="w-2 shrink-0">
                      {room.unread && <span className="block size-[7px] rounded-full bg-primary" />}
                    </span>
                    <span
                      className={`min-w-0 flex-1 truncate text-sm ${room.unread ? "font-medium" : ""}`}
                    >
                      {room.title}
                    </span>
                    <span className="max-w-[46%] truncate text-[13px] text-muted-foreground">
                      {state === "closed"
                        ? `Closed · ${room.decisionCount ? `${room.decisionCount} decision${room.decisionCount === 1 ? "" : "s"}` : "no decision"}`
                        : room.last
                          ? `${room.last.author === "human:desktop" ? "You" : room.last.author_name}: ${room.last.body}`
                          : ""}
                    </span>
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {listTime(room.closed_at ?? room.last?.created_at ?? room.started_at)}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ) : null;
      })}
      <StartMeeting open={open} onOpenChange={setOpen} />
    </section>
  );
}

function StartMeeting({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const feed = useMeetingFeed();
  const human = useHumanFeed();
  const projects = human.read.status === "ready" ? human.read.snapshot.projects : [];
  const environmentId = usePrimaryEnvironmentId();
  const navigate = useNavigate();
  const mutate = useAtomCommand(turnlessHumanEnvironment.meetingMutate, { reportFailure: false });
  const [title, setTitle] = useState("");
  const [projectId, setProjectId] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef<{ signature: string; id: string } | null>(null);
  const selectedProject =
    feed.options.find((option) => option.projectId === projectId) ?? feed.options[0];
  const candidates =
    selectedProject?.options.filter((option) =>
      option.title.toLowerCase().includes(filter.toLowerCase()),
    ) ?? [];
  const start = async () => {
    if (!environmentId || !selectedProject || !title.trim() || members.length === 0 || sending)
      return;
    const signature = JSON.stringify([selectedProject.projectId, title, members]);
    if (attempt.current?.signature !== signature) attempt.current = { signature, id: randomUUID() };
    setSending(true);
    setError("");
    const result = await mutate({
      environmentId,
      input: {
        action: "start",
        projectId: selectedProject.projectId,
        mutationId: attempt.current.id,
        title,
        members,
      },
    });
    setSending(false);
    if (
      result._tag !== "Success" ||
      result.value.status !== "accepted" ||
      !result.value.meetingId
    ) {
      setError("Couldn't start that meeting. Try again.");
      return;
    }
    const id = result.value.meetingId;
    attempt.current = null;
    setTitle("");
    setMembers([]);
    setFilter("");
    onOpenChange(false);
    feed.refresh();
    void navigate({ to: "/meetings/$id", params: { id } });
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Start a meeting</DialogTitle>
          <p className="text-sm text-muted-foreground">
            A group chat for you and the seats you pick. Everyone sees each line as it lands.
          </p>
        </DialogHeader>
        <div className="flex flex-col gap-4 px-6 pb-6 text-sm">
          <label className="flex flex-col gap-1">
            Title
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="What's this about?"
              maxLength={200}
            />
          </label>
          {feed.options.length > 1 && (
            <label className="flex flex-col gap-1">
              Project
              <select
                value={selectedProject?.projectId ?? ""}
                onChange={(e) => {
                  setProjectId(e.target.value);
                  setMembers([]);
                }}
              >
                {feed.options.map((option) => (
                  <option key={option.projectId} value={option.projectId}>
                    {projects.find((project) => project.projectId === option.projectId)?.name ??
                      "Project"}
                  </option>
                ))}
              </select>
            </label>
          )}
          <span className="font-medium">Who's in · {members.length + 1}</span>
          <Input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Search seats"
          />
          <div className="max-h-64 overflow-y-auto">
            <div className="flex justify-between py-2">
              <span>You</span>
              <span className="text-muted-foreground">Always in</span>
            </div>
            {candidates.map((option) => (
              <label key={option.id} className="flex items-center gap-2 py-2">
                <input
                  type="checkbox"
                  checked={members.includes(option.id)}
                  onChange={(e) =>
                    setMembers((current) =>
                      e.target.checked
                        ? [...current, option.id]
                        : current.filter((id) => id !== option.id),
                    )
                  }
                />
                <span className="flex-1">{option.title}</span>
                <span className="text-xs text-muted-foreground">{option.role}</span>
              </label>
            ))}
          </div>
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button size="xs" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              size="xs"
              disabled={!title.trim() || !members.length || sending || feed.status !== "ready"}
              onClick={() => void start()}
            >
              {sending ? "Starting…" : "Start meeting"}
            </Button>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
