import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, TurnlessFirstTeamInput } from "@t3tools/contracts";
import { useEffect, useRef } from "react";
import { serverEnvironment } from "../../state/server";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";

/** A company and team created before any account was ready; its lead agent is still to come. */
export type PendingTeam = Omit<TurnlessFirstTeamInput, "instanceId" | "model">;

const pendingKey = (environmentId: EnvironmentId) => `turnless-team-pending:${environmentId}`;

export function savePendingTeam(environmentId: EnvironmentId, team: TurnlessFirstTeamInput) {
  const { instanceId: _instanceId, model: _model, ...rest } = team;
  localStorage.setItem(pendingKey(environmentId), JSON.stringify(rest));
}

export function readPendingTeam(environmentId: EnvironmentId): PendingTeam | null {
  try {
    const saved = localStorage.getItem(pendingKey(environmentId));
    return saved ? (JSON.parse(saved) as PendingTeam) : null;
  } catch {
    return null;
  }
}

/**
 * Creates the team's lead agent as soon as an account is ready, under the same
 * operation, so the company and team already on screen gain their agent. A failure
 * keeps the pending team and tries again on the next account change.
 */
export function useFinishPendingTeam(environmentId: EnvironmentId) {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const create = useAtomCommand(turnlessHumanEnvironment.createFirstTeam, { reportFailure: false });
  const busy = useRef(false);
  useEffect(() => {
    const pending = readPendingTeam(environmentId);
    const ready = (providers ?? []).filter((p) => p.enabled && p.status === "ready");
    const chosen = ready[0];
    const model = chosen?.models[0];
    if (!pending || !chosen || !model || busy.current) return;
    busy.current = true;
    void (async () => {
      try {
        const result = await create({
          environmentId,
          input: { ...pending, instanceId: chosen.instanceId, model: model.slug },
        });
        if (result._tag === "Success") localStorage.removeItem(pendingKey(environmentId));
      } finally {
        busy.current = false;
      }
    })();
  }, [environmentId, providers]);
}
