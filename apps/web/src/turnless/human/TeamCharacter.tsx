import { useMemo, type ReactNode } from "react";
import {
  AgentCharacter,
  characterState,
  teamLooks,
  type CharacterLook,
  type CharacterState,
} from "./AgentCharacter";
import { useHumanFeed } from "./HumanFeed";
import { agentState } from "./model";
import type { HumanAgent } from "./ports";

const NO_LOOKS: ReadonlyMap<string, CharacterLook> = new Map();

/** Team members by thread ID and by name, plus every member's look, from the last known snapshot. */
export function useTeamAgents(): {
  readonly byId: ReadonlyMap<string, HumanAgent>;
  readonly byName: ReadonlyMap<string, HumanAgent>;
  readonly looks: ReadonlyMap<string, CharacterLook>;
} {
  const { read } = useHumanFeed();
  const snapshot =
    read.status === "ready" ? read.snapshot : read.status === "unavailable" ? read.previous : null;
  return useMemo(() => {
    const agents = snapshot?.agents ?? [];
    return {
      byId: new Map(agents.map((agent) => [agent.id, agent])),
      byName: new Map(agents.map((agent) => [agent.name, agent])),
      looks: agents.length ? teamLooks(agents) : NO_LOOKS,
    };
  }, [snapshot]);
}

/** The live character state of an agent: done only for a short while after it finishes. */
export function agentCharacterState(agent: HumanAgent, now?: number): CharacterState {
  return characterState(agentState(agent), agent.lastResult?.at ?? null, now);
}

/**
 * An agent's character outside the sidebar row. A still portrait by default, so a
 * list never shimmers and a finished row never shows today's state; `live` only
 * where one character stands for the agent (the Memory › Agents header). Looks the
 * agent up by thread ID, then by name; anyone else shows `fallback` (or nothing).
 */
export function TeamCharacter({
  id,
  name,
  size,
  live = false,
  state,
  label,
  className,
  fallback = null,
}: {
  readonly id?: string | null;
  readonly name?: string | null;
  readonly size: number;
  readonly live?: boolean;
  /** What this place knows better than the feed. */
  readonly state?: CharacterState;
  /** Give an accessible name only where no visible text names the agent. */
  readonly label?: boolean;
  readonly className?: string;
  readonly fallback?: ReactNode;
}) {
  const team = useTeamAgents();
  const agent = (id ? team.byId.get(id) : undefined) ?? (name ? team.byName.get(name) : undefined);
  const look = agent ? team.looks.get(agent.id) : undefined;
  if (!agent || !look) return fallback;
  return (
    <AgentCharacter
      look={look}
      size={size}
      mode={live ? "live" : "portrait"}
      state={state ?? agentCharacterState(agent)}
      {...(label ? { name: agent.name } : {})}
      {...(className ? { className } : {})}
    />
  );
}
