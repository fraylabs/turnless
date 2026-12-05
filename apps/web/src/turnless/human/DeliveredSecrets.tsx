// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { EnvironmentId, TurnlessDeliveredSecret } from "@t3tools/contracts";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { showDeliveredSecret, turnlessMobileEnvironment } from "../../state/turnlessMobile";
import { useAtomCommand } from "../../state/use-atom-command";
import { secretSummary } from "./DeliveredSecrets.logic";

const POLL_MS = 5_000;
/** A revealed value hides itself; it is never kept longer than this in the page. */
const HIDE_MS = 15_000;

export function DeliveredSecrets() {
  const environmentId = usePrimaryEnvironmentId();
  return environmentId ? (
    <DeliveredSecretsForEnvironment key={environmentId} environmentId={environmentId} />
  ) : null;
}

function DeliveredSecretsForEnvironment({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const list = useAtomCommand(turnlessMobileEnvironment.deliveredSecrets, { reportFailure: false });
  const reveal = useAtomCommand(showDeliveredSecret, { reportFailure: false, reportDefect: false });
  const remove = useAtomCommand(turnlessMobileEnvironment.deleteSecret, { reportFailure: false });
  const [secrets, setSecrets] = useState<ReadonlyArray<TurnlessDeliveredSecret>>([]);
  const [shown, setShown] = useState<{ readonly id: string; readonly value: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showGeneration = useRef(0);
  const desktop = window.desktopBridge;

  const hide = useCallback(() => {
    showGeneration.current += 1;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setShown(null);
  }, []);

  const refresh = useCallback(async () => {
    const result = await list({ environmentId, input: {} });
    if (result._tag === "Success") setSecrets(result.value.secrets);
  }, [environmentId, list]);

  useEffect(() => {
    queueMicrotask(() => void refresh());
    const poll = setInterval(() => void refresh(), POLL_MS);
    return () => {
      clearInterval(poll);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [refresh]);

  useEffect(() => {
    const hideForVisibility = () => {
      if (document.visibilityState !== "visible") hide();
    };
    const unsubscribe = desktop?.onDeliveredSecretHide?.(hide);
    window.addEventListener("blur", hide);
    document.addEventListener("visibilitychange", hideForVisibility);
    return () => {
      showGeneration.current += 1;
      window.removeEventListener("blur", hide);
      document.removeEventListener("visibilitychange", hideForVisibility);
      unsubscribe?.();
    };
  }, [desktop, hide]);

  async function show(id: string) {
    if (!desktop || !document.hasFocus()) return;
    hide();
    const generation = showGeneration.current;
    setProblem(null);
    const stillFocused = () => generation === showGeneration.current && document.hasFocus();
    const showValue = (value: string | null) => {
      if (!stillFocused()) return;
      if (value === null) {
        setProblem("Couldn't read that secret. It may already be deleted.");
        void refresh();
        return;
      }
      setShown({ id, value });
      timer.current = setTimeout(hide, HIDE_MS);
    };
    const result = await reveal({ environmentId, input: { id, show: showValue } });
    if (result._tag !== "Success" && stillFocused()) setProblem("Couldn't read that secret.");
  }

  async function copy(value: string) {
    const copied = await desktop?.copyDeliveredSecret?.(value).catch(() => false);
    if (!copied) setProblem("Couldn't copy that secret to the concealed clipboard.");
  }

  async function erase(id: string) {
    hide();
    setProblem(null);
    const result = await remove({ environmentId, input: { id } });
    if (result._tag !== "Success" || !result.value.deleted)
      setProblem("Couldn't delete that secret.");
    void refresh();
  }

  if (secrets.length === 0 && !problem) return null;
  return (
    <section aria-label="Delivered secrets" className="flex flex-col gap-3">
      <h2 className="text-sm font-semibold">Delivered secrets</h2>
      {secrets.map((secret) => (
        <article
          key={secret.id}
          className="rounded-lg border border-border bg-card px-4 py-3 text-sm"
        >
          <p className="font-semibold">{secret.label}</p>
          <p className="mt-1 text-muted-foreground">
            From {secret.from} · {secretSummary(secret)} ·{" "}
            {new Date(secret.deliveredAt).toLocaleString()}
          </p>
          {secret.unreadable ? (
            <p className="mt-2 text-muted-foreground">Unreadable</p>
          ) : shown?.id === secret.id ? (
            <>
              <pre
                aria-label="Secret value"
                className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-muted px-3 py-2 font-mono text-xs"
              >
                {shown.value}
              </pre>
              {/\r|\n/.test(shown.value) && (
                <p className="mt-2">Paste only into a password field.</p>
              )}
            </>
          ) : (
            <p aria-label="Secret masked" className="mt-2 font-mono">
              ••••••••
            </p>
          )}
          <div className="mt-3 flex gap-2">
            {shown?.id === secret.id ? (
              <>
                <Button size="sm" variant="outline" onClick={() => void copy(shown.value)}>
                  Copy
                </Button>
                <Button size="sm" variant="outline" onClick={hide}>
                  Hide
                </Button>
              </>
            ) : desktop && !secret.unreadable ? (
              <Button size="sm" variant="outline" onClick={() => void show(secret.id)}>
                Show
              </Button>
            ) : null}
            <Button size="sm" variant="destructive" onClick={() => void erase(secret.id)}>
              Delete
            </Button>
          </div>
        </article>
      ))}
      {problem ? (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      ) : null}
    </section>
  );
}
