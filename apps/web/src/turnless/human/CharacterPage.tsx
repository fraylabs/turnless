import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Button } from "../../components/ui/button";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../../components/ui/dialog";
import { Skeleton } from "../../components/ui/skeleton";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useHumanFeed } from "./HumanFeed";
import { CharacterMemory } from "./Memory";
import { agentState } from "./model";
import { TeamCharacter, useTeamAgents } from "./TeamCharacter";
import { ThreadRolePicker } from "./ThreadRolePicker";
import { PageEmpty, TurnlessPage } from "./TurnlessPage";

/**
 * A character's own page: who it is, a button to chat with it, its Skills (the role
 * picker) and what it remembers when it starts a new chat.
 */
export function CharacterPage({ threadId }: { readonly threadId: string }) {
  const environmentId = usePrimaryEnvironmentId();
  const team = useTeamAgents();
  const { read } = useHumanFeed();
  const agent = team.byId.get(threadId);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  if (!environmentId || (!agent && read.status === "loading"))
    return (
      <TurnlessPage title="Character">
        <Skeleton className="h-24 w-full rounded-lg" />
      </TurnlessPage>
    );
  if (!agent)
    return (
      <TurnlessPage title="Character">
        <PageEmpty
          title="This character isn’t on the company’s list"
          description={
            <Link to="/$environmentId/$threadId" params={{ environmentId, threadId }}>
              Open its chat
            </Link>
          }
        />
      </TurnlessPage>
    );
  return (
    <TurnlessPage title={agent.name}>
      <header className="flex min-w-0 items-center gap-4">
        <TeamCharacter id={agent.id} size={72} live label />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="truncate text-base font-semibold">{agent.name}</span>
          <span className="flex items-center gap-2 text-xs text-muted-foreground">
            {agent.role ? (
              <span className="rounded-full bg-primary/10 px-1.5 text-[11px] font-medium leading-4 text-primary">
                {agent.role}
              </span>
            ) : null}
            <span>{agentState(agent) ?? ""}</span>
          </span>
        </div>
        <Button size="xs" variant="outline" onClick={() => setSkillsOpen(true)}>
          Skills
        </Button>
        <Button
          size="xs"
          variant="outline"
          render={<Link to="/$environmentId/$threadId" params={{ environmentId, threadId }} />}
        >
          Open chat
        </Button>
      </header>
      <CharacterMemory environmentId={environmentId} agent={agent} now={now} />
      <Dialog open={skillsOpen} onOpenChange={setSkillsOpen}>
        <DialogPopup className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{agent.name}’s skills</DialogTitle>
          </DialogHeader>
          <div className="px-6 pb-6">
            <ThreadRolePicker
              environmentId={environmentId}
              threadId={agent.id}
              title={agent.name}
            />
          </div>
        </DialogPopup>
      </Dialog>
    </TurnlessPage>
  );
}
