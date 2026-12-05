import { useEffect, useRef, useState } from "react";
import { PackageIcon, ArrowUpRightIcon } from "lucide-react";
import {
  type CompanyPackPreview,
  type PackAccountRequest,
  type PackAccountResponse,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { turnlessAccountsConfigured } from "../../branding";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { CompanyPackSetup } from "../../components/onboarding/CompanyPackSetup";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";

export function PacksPage() {
  const environmentId = usePrimaryEnvironmentId();
  const previewPack = useAtomCommand(turnlessHumanEnvironment.previewPack, {
    reportFailure: false,
  });
  const [state, setState] = useState<PackAccountResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [setup, setSetup] = useState<
    { source: string; preview: CompanyPackPreview } | "local" | null
  >(null);
  const locked = useRef(false);
  const checkoutUntil = useRef(0);
  const account = window.desktopBridge?.packAccount;
  const accountsConfigured = turnlessAccountsConfigured();
  async function action(input: PackAccountRequest) {
    if (locked.current || !account) return;
    locked.current = true;
    setBusy(true);
    setError(null);
    try {
      const value = await account(input);
      setState(value);
      if (input.action === "sendCode") setCodeSent(true);
      if (input.action === "verifyCode") {
        setCodeSent(false);
        setCode("");
      }
      if (input.action === "buy") checkoutUntil.current = Date.now() + 2 * 60000;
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
    const focus = () => {
      if (checkoutUntil.current > Date.now()) void action({ action: "refresh" });
    };
    window.addEventListener("focus", focus);
    const poll = window.setInterval(focus, 5000);
    return () => {
      window.removeEventListener("focus", focus);
      window.clearInterval(poll);
    };
  }, []);
  const owns = (slug: string) =>
    state?.owned.includes(slug) ||
    Boolean(state?.allUntil && Date.parse(state.allUntil) > Date.now());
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
          {accountsConfigured ? (
            <section className="mb-7 rounded-xl border bg-card p-5" aria-label="Turnless account">
              {state?.signedIn ? (
                <div className="flex flex-wrap items-center gap-3">
                  <div className="mr-auto">
                    <p className="text-sm font-medium">{state.email}</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Your purchased packs appear here.
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => void action({ action: "refresh" })}
                  >
                    Refresh purchases
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void action({ action: "signOut" })}
                  >
                    Sign out everywhere
                  </Button>
                </div>
              ) : (
                <div className="grid gap-3">
                  <div>
                    <h2 className="text-sm font-semibold">Sign in for purchased packs</h2>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Use the same email you used at checkout. Starter needs no Turnless account.
                    </p>
                  </div>
                  <form
                    className="flex flex-wrap items-end gap-3"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void action(
                        codeSent
                          ? { action: "verifyCode", email, code }
                          : { action: "sendCode", email },
                      );
                    }}
                  >
                    <label className="grid min-w-56 flex-1 gap-1.5 text-xs">
                      Email
                      <Input
                        type="email"
                        autoComplete="email"
                        value={email}
                        disabled={busy || codeSent}
                        onChange={(event) => setEmail(event.target.value)}
                      />
                    </label>
                    {codeSent ? (
                      <label className="grid gap-1.5 text-xs">
                        Sign-in code
                        <Input
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          maxLength={6}
                          value={code}
                          onChange={(event) => setCode(event.target.value)}
                        />
                      </label>
                    ) : null}
                    <Button
                      type="submit"
                      disabled={busy || !account || !email || (codeSent && code.length !== 6)}
                    >
                      {busy ? "Please wait…" : codeSent ? "Sign in" : "Send code"}
                    </Button>
                    {codeSent ? (
                      <Button variant="ghost" disabled={busy} onClick={() => setCodeSent(false)}>
                        Change email
                      </Button>
                    ) : null}
                  </form>
                </div>
              )}
            </section>
          ) : null}
          {accountsConfigured && state?.preview ? (
            <p className="mb-4 text-xs text-muted-foreground">
              Local accounts preview. Checkout here is a synthetic rehearsal.
            </p>
          ) : null}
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
          {accountsConfigured && !account ? (
            <p className="mb-4 text-sm text-muted-foreground">
              Open the Mac app to browse purchased packs.
            </p>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            {(
              state?.packs.filter((pack) => accountsConfigured || pack.free) ?? [
                {
                  slug: "starter",
                  name: "Starter",
                  summary:
                    "Characters that turn one goal into useful private work and a clear handoff.",
                  free: true,
                  bundled: "starter",
                  status: "available",
                  price: null,
                },
              ]
            ).map((pack) => (
              <article key={pack.slug} className="flex flex-col rounded-xl border bg-card p-6">
                <div className="mb-5 flex items-center justify-between">
                  <span className="rounded-lg bg-primary/10 p-2.5 text-primary">
                    <PackageIcon className="size-5" />
                  </span>
                  <span className="text-xs font-medium text-muted-foreground">
                    {pack.free
                      ? "Free"
                      : owns(pack.slug)
                        ? "Owned"
                        : (pack.price?.display ?? "Price pending")}
                  </span>
                </div>
                <h2 className="text-lg font-semibold">{pack.name}</h2>
                <p className="mb-6 mt-2 flex-1 text-sm leading-6 text-muted-foreground">
                  {pack.summary}
                </p>
                <Button
                  variant={pack.free || owns(pack.slug) ? "default" : "outline"}
                  disabled={
                    busy ||
                    pack.status !== "available" ||
                    (!pack.free && !owns(pack.slug) && (!state?.signedIn || !pack.price))
                  }
                  onClick={() => {
                    if (pack.bundled === "starter") void starter();
                    else
                      void action({
                        action: pack.free || owns(pack.slug) ? "download" : "buy",
                        slug: pack.slug,
                      });
                  }}
                >
                  {pack.status !== "available" ? (
                    "Coming soon"
                  ) : pack.free || owns(pack.slug) ? (
                    "Install"
                  ) : (
                    <>
                      Buy <ArrowUpRightIcon className="size-3.5" />
                    </>
                  )}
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
