import { runtimeModeLabels } from "@t3tools/shared/runtimeModeLabels";
import { AccountSetup } from "./AccountSetup";
import { CompanyPackSetup } from "./CompanyPackSetup";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  INTERNAL_TOOLS_INCLUDED,
  RuntimeMode,
  TURNLESS_FIRST_CHARACTER_RUNTIME_MODE,
  type EnvironmentId,
  type TurnlessFirstTeamInput,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useEffect, useRef, useState } from "react";
import { usePrimaryEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCompleteOnboarding } from "../../onboarding/firstRun";
import { selectOnboardingProvidersByDriver } from "../../onboarding/providerReadiness.logic";
import { ensureLocalApi } from "../../localApi";
import { ProductWordmark } from "../../turnless/branding/ProductWordmark";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { markFirstArrival } from "../../turnless/human/firstArrival";
import { saveCompanySelection } from "../../turnless/human/CompanyScope";
import { savePendingTeam } from "../../turnless/human/pendingTeam";
import { randomUUID } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Spinner } from "../ui/spinner";
import { DeliveryHealth } from "../../turnless/human/DeliveryHealth";
import {
  defaultCompanyFolder,
  teamFolderSegment,
} from "../../../../../turnless/modules/company-folders.mjs";

const failureText = (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : "Setup could not be confirmed. Try again.";
};

/** Fades and scales the dialog out (180ms) before the first-run landing. */
function leaveWelcome(): Promise<void> {
  document.documentElement.setAttribute("data-turnless-welcome-leaving", "");
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  return new Promise((resolve) => window.setTimeout(resolve, reduced ? 0 : 180));
}

/** This Mac's first company, on one screen: account, company and folder, first character. */
export function TurnlessWelcome({ startFromPack = false }: { startFromPack?: boolean }) {
  const environment = usePrimaryEnvironment();
  // Packs other than the Starter are ours; the public build has no pack screen.
  const [pack, setPack] = useState(startFromPack && INTERNAL_TOOLS_INCLUDED);
  return (
    <Dialog open disablePointerDismissal onOpenChange={(_, event) => event.cancel()}>
      <DialogPopup
        data-turnless-welcome=""
        className="max-w-xl overflow-y-auto"
        showCloseButton={false}
        bottomStickOnMobile={false}
      >
        <DialogHeader>
          <ProductWordmark />
          <DialogTitle>{pack ? "Start from a pack" : "Set up your company"}</DialogTitle>
        </DialogHeader>
        {environment ? (
          pack ? (
            <CompanyPackSetup
              environmentId={environment.environmentId}
              onBack={() => setPack(false)}
            />
          ) : (
            <FirstTeam
              environmentId={environment.environmentId}
              {...(INTERNAL_TOOLS_INCLUDED ? { onPack: () => setPack(true) } : {})}
            />
          )
        ) : (
          <div className="grid gap-4 px-6 pb-6">
            <p>Connecting to this Mac. If this takes more than a few seconds, reopen Turnless.</p>
            <Button onClick={() => window.location.reload()}>Try again</Button>
          </div>
        )}
      </DialogPopup>
    </Dialog>
  );
}

type CompanyDraft = {
  operationId: string;
  companyName: string;
  title: string;
  folder: string;
  companyFolder?: string;
  agentName: string;
  purpose: string;
  selected: string;
  model: string;
  runtimeMode?: RuntimeMode;
  submitted?: TurnlessFirstTeamInput;
};
function FirstTeam({
  environmentId,
  onPack,
}: {
  environmentId: EnvironmentId;
  onPack?: () => void;
}) {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const create = useAtomCommand(turnlessHumanEnvironment.createFirstTeam, { reportFailure: false });
  const complete = useCompleteOnboarding();
  const navigate = useNavigate();
  const receiptKey = `turnless-company-setup:${environmentId}`;
  const [draft, setDraft] = useState<CompanyDraft>(() => {
    try {
      const saved = localStorage.getItem(receiptKey);
      if (saved) {
        const parsed = JSON.parse(saved) as CompanyDraft;
        if (
          /^[a-zA-Z0-9-]{1,80}$/.test(parsed.operationId) &&
          [
            parsed.companyName,
            parsed.title,
            parsed.folder,
            parsed.agentName,
            parsed.purpose,
            parsed.selected,
            parsed.model,
          ].every((v) => typeof v === "string")
        )
          return { ...parsed, companyFolder: parsed.companyFolder ?? "" };
      }
    } catch {
      /* Keep the saved receipt; never resubmit it under another operation. */
    }
    return {
      operationId: randomUUID(),
      companyName: "",
      title: "",
      folder: "",
      agentName: "Helper",
      purpose: "Help me turn ideas into finished work.",
      selected: "",
      model: "",
    };
  });
  const [savedBroken] = useState(() => {
    try {
      const saved = localStorage.getItem(receiptKey);
      if (!saved) return false;
      const parsed = JSON.parse(saved) as CompanyDraft;
      return (
        !/^[a-zA-Z0-9-]{1,80}$/.test(parsed.operationId) ||
        ![
          parsed.companyName,
          parsed.title,
          parsed.folder,
          parsed.agentName,
          parsed.purpose,
          parsed.selected,
          parsed.model,
        ].every((v) => typeof v === "string")
      );
    } catch {
      return true;
    }
  });
  const [setupDriver, setSetupDriver] = useState<"codex" | "claudeAgent">("codex");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(
    savedBroken ? "Your saved setup couldn't be read. Reopen Turnless and try again." : null,
  );
  const pending = useRef(false);
  const locked = creating || draft.submitted !== undefined;
  useEffect(() => {
    if (savedBroken) return;
    try {
      localStorage.setItem(receiptKey, JSON.stringify(draft));
    } catch {
      setError("Your setup can't be saved. Free up storage, then try again.");
    }
  }, [draft, receiptKey, savedBroken]);
  const update = (values: Partial<CompanyDraft>) =>
    setDraft((current) => ({ ...current, ...values }));
  const companyFolder =
    draft.companyFolder?.trim() || defaultCompanyFolder("~", draft.companyName || "Company");
  const teamFolder = `${companyFolder.replace(/\/$/, "")}/${teamFolderSegment(draft.title || "Work")}`;
  const byDriver = selectOnboardingProvidersByDriver(providers);
  const ready = (providers ?? []).filter((p) => p.enabled && p.status === "ready");
  const chosen = ready.find((p) => p.instanceId === draft.selected) ?? ready[0];
  const model = chosen?.models.find((m) => m.slug === draft.model) ?? chosen?.models[0];
  async function refreshAccounts() {
    const result = await refresh({ environmentId, input: {} });
    if (result._tag !== "Success")
      setError("Could not check your accounts. Check your connection and try again.");
  }
  useEffect(() => {
    void refreshAccounts();
  }, [environmentId]);
  async function chooseFolder() {
    try {
      const folder = await ensureLocalApi().dialogs.pickFolder();
      if (folder) update({ companyFolder: folder });
    } catch {
      setError("The folder picker couldn't open. Enter a folder path, then continue.");
    }
  }
  const runtimeMode =
    (draft.submitted ? draft.submitted.runtimeMode : draft.runtimeMode) ??
    TURNLESS_FIRST_CHARACTER_RUNTIME_MODE;
  async function startTeam() {
    if (pending.current) return;
    pending.current = true;
    setCreating(true);
    setError(null);
    const submitted = draft.submitted ?? {
      operationId: draft.operationId,
      companyName: draft.companyName.trim(),
      title: draft.title.trim() || "Work",
      companyFolder,
      agentName: draft.agentName.trim(),
      purpose: draft.purpose.trim(),
      runtimeMode,
      // Without an account the team is still created; its lead follows once one is ready.
      ...(chosen && model ? { instanceId: chosen.instanceId, model: model.slug } : {}),
    };
    const savedDraft = { ...draft, submitted };
    setDraft(savedDraft);
    try {
      localStorage.setItem(receiptKey, JSON.stringify(savedDraft));
      const result = await create({ environmentId, input: submitted });
      if (result._tag !== "Success") {
        setError(failureText(result));
        return;
      }
      await complete();
      if (result.value.companyId) saveCompanySelection(environmentId, result.value.companyId);
      if (!submitted.instanceId) {
        savePendingTeam(environmentId, submitted);
        localStorage.removeItem(receiptKey);
        await leaveWelcome();
        await navigate({ to: "/inbox", replace: true });
        return;
      }
      localStorage.removeItem(receiptKey);
      markFirstArrival(result.value.threadId);
      await leaveWelcome();
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams({ environmentId, threadId: result.value.threadId }),
        replace: true,
      });
    } catch {
      setError("Setup couldn't be confirmed. Try again to open the same character.");
    } finally {
      document.documentElement.removeAttribute("data-turnless-welcome-leaving");
      pending.current = false;
      setCreating(false);
    }
  }
  const valid = draft.companyName.trim() && draft.agentName.trim() && draft.purpose.trim();
  return (
    <div className="grid gap-6 px-6 pb-6">
      <section className="grid gap-3" aria-label="Your accounts">
        <h3 className="text-sm font-medium">Sign in to Claude or Codex</h3>
        {ready.length ? (
          <div className="grid grid-cols-2 gap-3">
            <label className="grid gap-1.5 text-sm">
              Account
              <select
                aria-label="Character account"
                className="rounded-md border bg-background px-3 py-2"
                value={chosen?.instanceId ?? ""}
                disabled={locked}
                onChange={(e) => update({ selected: e.target.value, model: "" })}
              >
                {ready.map((p) => (
                  <option key={p.instanceId} value={p.instanceId}>
                    {p.displayName || (p.driver === "claudeAgent" ? "Claude" : "Codex")}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1.5 text-sm">
              Model
              <select
                aria-label="Character model"
                className="rounded-md border bg-background px-3 py-2"
                value={model?.slug ?? ""}
                disabled={locked}
                onChange={(e) => update({ model: e.target.value })}
              >
                {chosen?.models.map((m) => (
                  <option key={m.slug} value={m.slug}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : (
          <>
            <DeliveryHealth />
            <div className="flex gap-2" role="group" aria-label="Choose an account">
              <Button
                variant="outline"
                aria-pressed={setupDriver === "claudeAgent"}
                onClick={() => setSetupDriver("claudeAgent")}
              >
                Claude
              </Button>
              <Button
                variant="outline"
                aria-pressed={setupDriver === "codex"}
                onClick={() => setSetupDriver("codex")}
              >
                Codex
              </Button>
            </div>
            <AccountSetup
              key={setupDriver}
              environmentId={environmentId}
              driver={setupDriver}
              provider={byDriver.get(setupDriver)}
              onChanged={refreshAccounts}
            />
            <p className="text-xs text-muted-foreground">
              You can create the company now. Your character starts once you sign in.
            </p>
          </>
        )}
      </section>
      <section className="grid gap-3 border-t pt-4" aria-label="Your company">
        <label className="grid gap-1.5 text-sm font-medium">
          Company name
          <Input
            autoFocus
            placeholder="e.g. Acme"
            value={draft.companyName}
            maxLength={100}
            disabled={locked}
            onChange={(e) => update({ companyName: e.target.value })}
          />
        </label>
        <label className="grid gap-1.5 text-sm font-medium">
          Folder
          <div className="flex gap-2">
            <Input
              aria-label="Company folder"
              value={companyFolder}
              disabled={locked}
              onChange={(event) => update({ companyFolder: event.target.value })}
            />
            <Button variant="outline" disabled={locked} onClick={() => void chooseFolder()}>
              Browse…
            </Button>
          </div>
        </label>
        <p className="text-xs text-muted-foreground">
          Turnless creates the folder. Your character works in{" "}
          <span className="break-all">{teamFolder}</span>.
        </p>
      </section>
      <section className="grid gap-3 border-t pt-4" aria-label="Your first character">
        <div className="grid grid-cols-[1fr_2fr] gap-3">
          <label className="grid gap-1.5 text-sm font-medium">
            Character name
            <Input
              value={draft.agentName}
              maxLength={100}
              disabled={locked}
              onChange={(e) => update({ agentName: e.target.value })}
            />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            What is it for?
            <Input
              value={draft.purpose}
              maxLength={1000}
              disabled={locked}
              onChange={(e) => update({ purpose: e.target.value })}
            />
          </label>
        </div>
        <label className="grid gap-1.5 text-sm font-medium">
          What can it do without asking?
          <select
            aria-label="Character access"
            className="rounded-md border bg-background px-3 py-2 font-normal"
            value={runtimeMode}
            disabled={locked}
            onChange={(e) => update({ runtimeMode: e.target.value as RuntimeMode })}
          >
            {RuntimeMode.literals.map((value) => (
              <option key={value} value={value}>
                {runtimeModeLabels[value]}
              </option>
            ))}
          </select>
        </label>
        <p className="text-xs text-muted-foreground">
          It introduces itself, writes a short plan and asks what you'd like done first.
        </p>
      </section>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex items-center justify-between gap-3 border-t pt-4">
        <span>
          {onPack ? (
            <Button variant="ghost" disabled={locked} onClick={onPack}>
              Start from a pack
            </Button>
          ) : null}
        </span>
        <Button
          disabled={creating || savedBroken || !valid}
          onClick={() => {
            setError(null);
            void startTeam();
          }}
        >
          {creating ? (
            <>
              <Spinner />
              Creating…
            </>
          ) : draft.submitted ? (
            "Try again"
          ) : chosen && model ? (
            "Create character"
          ) : (
            "Create company"
          )}
        </Button>
      </div>
    </div>
  );
}
