import { useEffect, useRef, useState } from "react";
import { PackageIcon } from "lucide-react";
import {
  type CompanyPackPreview,
  type PackAccountRequest,
  type PackAccountResponse,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { CompanyPackSetup } from "../../components/onboarding/CompanyPackSetup";
import { Button } from "../../components/ui/button";

export function PacksPage() {
  const environmentId = usePrimaryEnvironmentId();
  const previewPack = useAtomCommand(turnlessHumanEnvironment.previewPack, {
    reportFailure: false,
  });
  const [state, setState] = useState<PackAccountResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [setup, setSetup] = useState<
    { source: string; preview: CompanyPackPreview } | "local" | null
  >(null);
  const locked = useRef(false);
  const account = window.desktopBridge?.packAccount;
  async function action(input: PackAccountRequest) {
    if (locked.current || !account) return;
    locked.current = true;
    setBusy(true);
    setError(null);
    try {
      const value = await account(input);
      setState(value);
      if (value.download && environmentId) {
        const result = await previewPack({
          environmentId,
          input: {
            source: value.download.source,
            expectedId: value.download.slug,
            expectedVersion: value.download.version,
          },
        });
        if (result._tag !== "Success") {
          const cause = squashAtomCommandFailure(result);
          throw new Error(
            cause instanceof Error
              ? cause.message
              : "The downloaded pack couldn't be reviewed. Try again.",
          );
        }
        setSetup({ source: value.download.source, preview: result.value });
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "The pack action couldn't finish. Try again.",
      );
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  async function starter() {
    if (!environmentId || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await previewPack({ environmentId, input: { source: "bundled:starter" } });
      if (result._tag !== "Success") {
        const cause = squashAtomCommandFailure(result);
        setError(cause instanceof Error ? cause.message : "Starter couldn't be opened. Try again.");
        return;
      }
      setSetup({ source: "bundled:starter", preview: result.value });
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  useEffect(() => {
    void action({ action: "state" });
  }, []);
  return (
    <main className="mx-auto w-full max-w-5xl overflow-y-auto px-6 py-8 sm:px-10">
      <div className="mb-8 flex items-start justify-between gap-4">
        <div>
          <p className="mb-2 text-xs font-medium text-primary">Company packs</p>
          <h1 className="text-2xl font-semibold tracking-tight">
            Start with a team that knows its job.
          </h1>
          <p className="mt-3 max-w-xl text-sm leading-6 text-muted-foreground">
            Teams, agent briefs, starting memory and skills, together in one open pack. Review it,
            choose where it works, then make it yours.
          </p>
        </div>
        <Button variant="outline" disabled={busy} onClick={() => setSetup("local")}>
          Add a local pack
        </Button>
      </div>
      {setup && environmentId ? (
        <section className="mx-auto max-w-xl rounded-xl border bg-card pt-6">
          <h2 className="px-6 pb-4 text-lg font-semibold">Install a company</h2>
          <CompanyPackSetup
            key={setup === "local" ? "local" : setup.preview.digest}
            environmentId={environmentId}
            onBack={() => setSetup(null)}
            {...(setup === "local"
              ? {}
              : { initialSource: setup.source, initialPreview: setup.preview })}
          />
        </section>
      ) : (
        <>
          {state?.catalogueError ? (
            <div className="mb-4 flex items-center gap-3 text-sm text-muted-foreground">
              <span>{state.catalogueError}</span>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => void action({ action: "refresh" })}
              >
                Try again
              </Button>
            </div>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            {(
              state?.packs ?? [
                {
                  slug: "starter",
                  name: "Starter",
                  summary:
                    "Characters that turn one goal into useful private work and a clear handoff.",
                  free: true,
                  bundled: "starter",
                  status: "available",
                },
              ]
            ).map((pack) => (
              <article key={pack.slug} className="flex flex-col rounded-xl border bg-card p-6">
                <div className="mb-5 flex items-center justify-between">
                  <span className="rounded-lg bg-primary/10 p-2.5 text-primary">
                    <PackageIcon className="size-5" />
                  </span>
                  <span className="text-xs font-medium text-muted-foreground">Free</span>
                </div>
                <h2 className="text-lg font-semibold">{pack.name}</h2>
                <p className="mb-6 mt-2 flex-1 text-sm leading-6 text-muted-foreground">
                  {pack.summary}
                </p>
                <Button
                  disabled={busy || pack.status !== "available"}
                  onClick={() => {
                    if (pack.bundled === "starter") void starter();
                    else void action({ action: "download", slug: pack.slug });
                  }}
                >
                  {pack.status !== "available" ? "Coming soon" : "Install"}
                </Button>
              </article>
            ))}
          </div>
          <p className="mt-6 text-xs leading-5 text-muted-foreground">
            Installing a pack creates a new company. It does not connect integrations, sign in to
            services or start agents automatically.
          </p>
        </>
      )}
      {error ? (
        <p role="alert" className="mt-5 text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </main>
  );
}
