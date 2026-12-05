import { useEffect, useState, type FormEvent } from "react";
import { FolderOpenIcon, PlusIcon, Trash2Icon } from "lucide-react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { usePrimarySettings } from "../../hooks/useSettings";
import { useCompanyScope } from "../../turnless/human/CompanyScope";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

export function CompanyFoldersSettings() {
  const scope = useCompanyScope();
  const company = scope?.current;
  const environmentId = usePrimaryEnvironmentId();
  const administrators = usePrimarySettings((settings) => settings.rosterAdministrators);
  const update = useAtomCommand(turnlessHumanEnvironment.updateCompanyWriteFolders, {
    reportFailure: false,
  });
  const [exceptions, setExceptions] = useState<readonly string[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isAdmin =
    company?.teams.some((team) => team.threadIds.some((id) => administrators.includes(id))) ??
    false;

  useEffect(() => {
    setExceptions(company?.writeExceptions ?? []);
    setError(null);
  }, [company?.id, company?.writeExceptions]);

  const save = async (next: readonly string[]) => {
    if (!company || !environmentId || busy) return;
    setBusy(true);
    setError(null);
    const result = await update({
      environmentId,
      input: { companyId: company.id, exceptions: next },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setError("Allowed folders couldn't be saved. Check the path and try again.");
      return;
    }
    setExceptions(result.value.exceptions);
    scope?.refresh();
  };

  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const path = draft.trim();
    if (!path) return;
    if (exceptions.includes(path)) {
      setError("That folder is already allowed.");
      return;
    }
    setDraft("");
    void save([...exceptions, path]);
  };

  if (!company) {
    return (
      <SettingsPageContainer>
        <SettingsSection title="Company folders">
          <p className="px-4 py-3 text-sm text-muted-foreground">
            Select a company to see its allowed folders.
          </p>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  return (
    <SettingsPageContainer className="gap-8">
      <SettingsSection title="Company folder">
        <FolderRow label={company.name} folder={company.folder} fixed />
      </SettingsSection>

      <SettingsSection title="Project folders">
        {company.projectFolders.length ? (
          company.projectFolders.map((project) => (
            <FolderRow key={project.projectId} label={project.title} folder={project.folder} />
          ))
        ) : (
          <p className="px-4 py-3 text-sm text-muted-foreground">No project folders.</p>
        )}
      </SettingsSection>

      <SettingsSection title="Additional allowed folders">
        <p className="px-4 pt-3 text-xs text-muted-foreground">
          Agents can write here as well as in the company and project folders. Changes apply when
          each agent starts a new session.
        </p>
        {exceptions.map((folder) => (
          <div key={folder} className="flex min-w-0 items-center gap-3 px-4 py-3">
            <FolderOpenIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 break-all font-mono text-xs">{folder}</span>
            {isAdmin ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove ${folder}`}
                title="Remove allowed folder"
                disabled={busy}
                onClick={() => void save(exceptions.filter((path) => path !== folder))}
              >
                <Trash2Icon />
              </Button>
            ) : null}
          </div>
        ))}
        {isAdmin ? (
          <form onSubmit={add} className="flex items-center gap-2 px-4 py-3">
            <Input
              aria-label="Folder path"
              placeholder="~/Downloads or /path/to/folder"
              value={draft}
              disabled={busy}
              onChange={(event) => setDraft(event.currentTarget.value)}
            />
            <Button type="submit" size="sm" disabled={busy || !draft.trim()}>
              <PlusIcon />
              Add folder
            </Button>
          </form>
        ) : (
          <p className="px-4 py-3 text-xs text-muted-foreground">
            A company administrator can add or remove allowed folders.
          </p>
        )}
        {error ? (
          <p role="alert" className="px-4 pb-3 text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function FolderRow({
  label,
  folder,
  fixed = false,
}: {
  readonly label: string;
  readonly folder: string;
  readonly fixed?: boolean;
}) {
  return (
    <div className="flex min-w-0 items-center gap-3 px-4 py-3">
      <FolderOpenIcon className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{label}</span>
        <span className="block break-all font-mono text-xs text-muted-foreground">{folder}</span>
      </span>
      {fixed ? <span className="text-xs text-muted-foreground">Fixed</span> : null}
    </div>
  );
}
