import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  ThreadId,
  type EnvironmentId,
  type CompanyPackPreview,
  type CompanyPackInstallInput,
  type CompanyPackInstallation,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useEffect, useRef, useState } from "react";
import { serverEnvironment } from "../../state/server";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCompleteOnboarding } from "../../onboarding/firstRun";
import { ensureLocalApi } from "../../localApi";
import { saveCompanySelection } from "../../turnless/human/CompanyScope";
import { buildThreadRouteParams } from "../../threadRoutes";
import { randomUUID } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { AccountSetup } from "./AccountSetup";
import { selectOnboardingProvidersByDriver } from "../../onboarding/providerReadiness.logic";
import { companyFolderSegment } from "../../../../../turnless/modules/company-folders.mjs";

type Draft = {
  operationId: string;
  source: string;
  companyName: string;
  workFolder: string;
  preview?: CompanyPackPreview | undefined;
  submitted?: CompanyPackInstallInput;
  installed?: CompanyPackInstallation;
};
function shortWorkLocation(value: string): string {
  const home = value.replace(/^\/Users\/[^/]+(?=\/|$)/, "~");
  return home.length <= 48 ? home : `…/${home.split("/").filter(Boolean).at(-1) ?? home}`;
}
const failure = (value: Parameters<typeof squashAtomCommandFailure>[0]) => {
  const cause = squashAtomCommandFailure(value);
  return cause instanceof Error ? cause.message : "Could not confirm this action. Try again.";
};
export function CompanyPackSetup({
  environmentId,
  onBack,
  initialSource,
  initialPreview,
}: {
  environmentId: EnvironmentId;
  onBack: () => void;
  initialSource?: string;
  initialPreview?: CompanyPackPreview;
}) {
  const [editingWorkFolder, setEditingWorkFolder] = useState(false);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const previewPack = useAtomCommand(turnlessHumanEnvironment.previewPack, {
    reportFailure: false,
  });
  const installPack = useAtomCommand(turnlessHumanEnvironment.installPack, {
    reportFailure: false,
  });
  const updateChecklist = useAtomCommand(turnlessHumanEnvironment.packChecklist, {
    reportFailure: false,
  });
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const complete = useCompleteOnboarding();
  const navigate = useNavigate();
  const key = `turnless-pack-setup:${environmentId}:${initialPreview?.digest ?? "local"}`;
  const [draft, setDraft] = useState<Draft>(() => {
    try {
      const saved = localStorage.getItem(key);
      if (saved) {
        const value = JSON.parse(saved) as Draft;
        if (
          /^[a-zA-Z0-9-]{1,80}$/.test(value.operationId) &&
          [value.source, value.companyName, value.workFolder].every((v) => typeof v === "string")
        )
          return value;
      }
    } catch {
      /* A new selection is explicit; native receipts still prevent duplicate retries. */
    }
    return {
      operationId: randomUUID(),
      source: initialSource ?? "",
      companyName: initialPreview?.manifest.company.name ?? "",
      workFolder: "",
      ...(initialPreview ? { preview: initialPreview } : {}),
    };
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [account, setAccount] = useState("");
  const [model, setModel] = useState("");
  const [setupDriver, setSetupDriver] = useState<"codex" | "claudeAgent">("codex");
  const pending = useRef(false);
  const ready = (providers ?? []).filter((p) => p.enabled && p.status === "ready");
  const byDriver = selectOnboardingProvidersByDriver(providers);
  const chosen =
    ready.find((p) => p.instanceId === (draft.submitted?.instanceId ?? account)) ?? ready[0];
  const selectedModel =
    chosen?.models.find((m) => m.slug === (draft.submitted?.model ?? model)) ?? chosen?.models[0];
  const companyParent = draft.workFolder.trim() || "~/Turnless";
  const companyFolder = `${companyParent.replace(/\/$/, "")}/${companyFolderSegment(draft.companyName || "Company")}`;
  const change = (value: Partial<Draft>) => setDraft((old) => ({ ...old, ...value }));
  useEffect(() => {
    void refresh({ environmentId, input: {} });
  }, [environmentId, refresh]);
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(draft));
    } catch {
      setError("Setup could not be saved. Free some storage before installing.");
    }
  }, [draft, key]);
  async function action(run: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not confirm setup. Try again.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  async function inspect(source: string) {
    await action(async () => {
      const result = await previewPack({ environmentId, input: { source } });
      if (result._tag !== "Success") {
        setError(failure(result));
        return;
      }
      change({ source, preview: result.value, companyName: result.value.manifest.company.name });
    });
  }
  async function choose(kind: "folder" | "zip") {
    await action(async () => {
      const source =
        kind === "folder"
          ? await ensureLocalApi().dialogs.pickFolder()
          : await window.desktopBridge?.pickCompanyPackZip?.();
      if (!source) return;
      const result = await previewPack({ environmentId, input: { source } });
      if (result._tag !== "Success") {
        setError(failure(result));
        return;
      }
      change({ source, preview: result.value, companyName: result.value.manifest.company.name });
    });
  }
  async function install() {
    if (!draft.preview || !chosen || !selectedModel) return;
    await action(async () => {
      const input = draft.submitted ?? {
        stageId: draft.preview!.stageId,
        digest: draft.preview!.digest,
        operationId: draft.operationId,
        companyName: draft.companyName.trim(),
        workFolder: draft.workFolder.trim(),
        companyFolder,
        instanceId: chosen.instanceId,
        model: selectedModel.slug,
      };
      // Persist the exact operation before sending. A retry uses this selection.
      const saved = { ...draft, submitted: input };
      localStorage.setItem(key, JSON.stringify(saved));
      setDraft(saved);
      const result = await installPack({ environmentId, input });
      if (result._tag !== "Success") {
        setError(failure(result));
        return;
      }
      change({ installed: result.value });
      saveCompanySelection(environmentId, result.value.companyId);
      // Keep first-run mounted until the checklist is reviewed and Open company is chosen.
    });
  }
  async function openCompany() {
    if (!draft.installed) return;
    await action(async () => {
      await complete();
      saveCompanySelection(environmentId, draft.installed!.companyId);
      localStorage.removeItem(key);
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams({
          environmentId,
          threadId: ThreadId.make(draft.installed!.leadThreadId),
        }),
        replace: true,
      });
    });
  }
  const characterCount =
    draft.installed?.agents.length ?? draft.preview?.manifest.agents.length ?? 0;
  const skillCount = draft.preview?.manifest.skills.length ?? 0;
  const characterCountLabel = `${characterCount} ${characterCount === 1 ? "character" : "characters"}`;
  const skillCountLabel = `${skillCount} ${skillCount === 1 ? "skill" : "skills"}`;

  return (
    <div className="grid gap-5 px-6 pb-6">
      {draft.installed ? (
        <>
          <p className="text-sm">
            <strong>{draft.installed.companyName}</strong> is ready, with {characterCountLabel}.
          </p>
          <p className="text-sm text-muted-foreground">
            Review setup before asking your characters to use an integration. Nothing was connected
            or signed in during installation.
          </p>
          <div className="grid gap-3">
            {draft.installed.checklist.map((item) => (
              <label key={item.id} className="flex items-start gap-3 rounded-lg border p-3">
                <input
                  type="checkbox"
                  className="mt-1 accent-primary"
                  checked={item.checked}
                  disabled={busy}
                  onChange={(event) =>
                    void action(async () => {
                      const result = await updateChecklist({
                        environmentId,
                        input: {
                          operationId: draft.operationId,
                          itemId: item.id,
                          checked: event.target.checked,
                        },
                      });
                      if (result._tag !== "Success") setError(failure(result));
                      else change({ installed: result.value });
                    })
                  }
                />
                <span className="grid gap-1 text-sm">
                  <span className="font-medium">
                    {item.title}
                    {item.required ? "" : " · Optional"}
                  </span>
                  <span className="text-muted-foreground">{item.description}</span>
                  {item.url ? (
                    <button
                      type="button"
                      className="w-fit text-primary underline"
                      onClick={(event) => {
                        event.preventDefault();
                        void ensureLocalApi()
                          .shell.openExternal(item.url!)
                          .catch(() => setError("The link couldn't open. Try again."));
                      }}
                    >
                      Open setup site
                    </button>
                  ) : null}
                </span>
              </label>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            A check records your acknowledgement. It does not verify a connection.
          </p>
          <Button disabled={busy} onClick={() => void openCompany()}>
            Open company
          </Button>
        </>
      ) : draft.preview ? (
        <>
          <div>
            <h3 className="font-semibold">{draft.preview.manifest.name}</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              {draft.preview.manifest.description}
            </p>
          </div>
          <p className="text-sm">
            {characterCountLabel} · {skillCountLabel}
          </p>
          <details className="rounded-lg border p-3 text-sm">
            <summary className="cursor-pointer font-medium">Characters by working folder</summary>
            <ul className="mt-3 grid gap-2">
              {draft.preview.manifest.teams.map((team) => (
                <li key={team.id}>
                  <strong>{team.name}</strong>
                  <p className="text-muted-foreground">
                    {draft
                      .preview!.manifest.agents.filter((a) => a.team === team.id)
                      .map((a) => a.name)
                      .join(", ") || "No characters"}
                  </p>
                </li>
              ))}
            </ul>
          </details>
          <label className="grid gap-2 text-sm">
            Company name
            <Input
              value={draft.companyName}
              disabled={busy || Boolean(draft.submitted)}
              onChange={(event) => change({ companyName: event.target.value })}
            />
          </label>
          <label className="grid gap-2 text-sm">
            Where should Turnless create the company folder?
            <div className="flex gap-2">
              <Input
                placeholder="~/Turnless (default)"
                value={editingWorkFolder ? draft.workFolder : shortWorkLocation(draft.workFolder)}
                title={draft.workFolder}
                onFocus={() => setEditingWorkFolder(true)}
                onBlur={() => setEditingWorkFolder(false)}
                disabled={busy || Boolean(draft.submitted)}
                onChange={(event) => change({ workFolder: event.target.value })}
              />
              <Button
                variant="outline"
                disabled={busy || Boolean(draft.submitted)}
                onClick={() =>
                  void action(async () => {
                    const folder = await ensureLocalApi().dialogs.pickFolder();
                    if (folder) change({ workFolder: folder });
                  })
                }
              >
                Browse…
              </Button>
            </div>
          </label>
          <p className="text-xs text-muted-foreground">
            Company folder: <span className="break-all">{companyFolder}</span>. Turnless creates it
            automatically; all working folders are created inside it.
          </p>
          {chosen ? (
            <div className="grid grid-cols-2 gap-3">
              <label className="grid gap-2 text-sm">
                Account
                <select
                  aria-label="Pack account"
                  className="rounded-md border bg-background p-2"
                  disabled={busy || Boolean(draft.submitted)}
                  value={chosen.instanceId}
                  onChange={(event) => {
                    setAccount(event.target.value);
                    setModel("");
                  }}
                >
                  {ready.map((provider) => (
                    <option key={provider.instanceId} value={provider.instanceId}>
                      {provider.displayName ||
                        (provider.driver === "claudeAgent" ? "Claude" : "Codex")}
                    </option>
                  ))}
                </select>
              </label>
              <label className="grid gap-2 text-sm">
                Model
                <select
                  aria-label="Pack model"
                  className="rounded-md border bg-background p-2"
                  disabled={busy || Boolean(draft.submitted)}
                  value={selectedModel?.slug ?? ""}
                  onChange={(event) => setModel(event.target.value)}
                >
                  {chosen.models.map((value) => (
                    <option key={value.slug} value={value.slug}>
                      {value.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          ) : (
            <div className="grid gap-3">
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  aria-pressed={setupDriver === "codex"}
                  onClick={() => setSetupDriver("codex")}
                >
                  Codex
                </Button>
                <Button
                  variant="outline"
                  aria-pressed={setupDriver === "claudeAgent"}
                  onClick={() => setSetupDriver("claudeAgent")}
                >
                  Claude
                </Button>
              </div>
              <AccountSetup
                key={setupDriver}
                environmentId={environmentId}
                driver={setupDriver}
                provider={byDriver.get(setupDriver)}
                onChanged={async () => {
                  await refresh({ environmentId, input: {} });
                }}
              />
            </div>
          )}
          <div className="flex justify-between gap-2">
            <Button
              variant="ghost"
              disabled={busy || Boolean(draft.submitted)}
              onClick={() => change({ preview: undefined })}
            >
              Choose another pack
            </Button>
            <Button
              disabled={
                busy ||
                !chosen ||
                !selectedModel ||
                !draft.companyName.trim() ||
                !draft.workFolder.trim()
              }
              onClick={() => void install()}
            >
              {busy ? "Installing…" : draft.submitted ? "Try again" : "Install company"}
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            Choose a local Company pack or start with the bundled Starter. Packs include characters,
            instructions and skills you can review before use.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} onClick={() => void inspect("bundled:starter")}>
              Use Starter
            </Button>
            <Button variant="outline" disabled={busy} onClick={() => void choose("folder")}>
              Choose folder…
            </Button>
            <Button
              variant="outline"
              disabled={busy || !window.desktopBridge?.pickCompanyPackZip}
              onClick={() => void choose("zip")}
            >
              Choose ZIP…
            </Button>
          </div>
          <label className="grid gap-2 text-sm">
            Pack folder or ZIP
            <Input
              placeholder="Enter a full local path"
              value={draft.source}
              disabled={busy}
              onChange={(event) => change({ source: event.target.value })}
            />
          </label>
          <div className="flex justify-between">
            <Button variant="ghost" disabled={busy} onClick={onBack}>
              Back
            </Button>
            <Button
              disabled={busy || !draft.source.trim()}
              onClick={() => void inspect(draft.source.trim())}
            >
              Review pack
            </Button>
          </div>
        </>
      )}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
