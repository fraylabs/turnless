import { useAtomValue } from "@effect/atom-react";
import { FolderOpenIcon } from "lucide-react";
import { useAtomCommand } from "../../state/use-atom-command";
import { shellEnvironment } from "../../state/shell";
import { serverEnvironment } from "../../state/server";
import { useCompanyScope } from "./CompanyScope";
import { Button } from "../../components/ui/button";
import { revealInFileExplorerLabelForOs } from "../../components/preview/fileExplorerLabel";

export function CompanyFolderEntry() {
  const scope = useCompanyScope();
  const company = scope?.current;
  if (!company) return null;
  return <FolderPathEntry label="Company folder" folder={company.folder} borderBottom />;
}

export function FolderPathEntry({
  label,
  folder,
  borderBottom = false,
}: {
  readonly label: string;
  readonly folder: string;
  readonly borderBottom?: boolean;
}) {
  const scope = useCompanyScope();
  const config = useAtomValue(serverEnvironment.configValueAtom(scope?.environmentId ?? null));
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, {
    reportFailure: false,
  });
  if (!scope) return null;
  const folderLabel = folder.replace(/^\/Users\/[^/]+(?=\/|$)/, "~");
  const fileManagerAvailable = config?.availableEditors.includes("file-manager") ?? false;
  const openLabel = config
    ? revealInFileExplorerLabelForOs(config.environment.platform.os).replace(
        /^Reveal in /,
        "Open in ",
      )
    : "Open folder";
  return (
    <div className={`grid gap-2 px-6 pb-4 text-sm${borderBottom ? " border-b" : ""}`}>
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <span className="break-all" title={folder}>
        {folderLabel}
      </span>
      {fileManagerAvailable ? (
        <Button
          type="button"
          variant="ghost"
          className="w-fit px-2"
          onClick={() =>
            void openInEditor({
              environmentId: scope.environmentId,
              input: { cwd: folder, editor: "file-manager" },
            })
          }
        >
          <FolderOpenIcon aria-hidden />
          {openLabel}
        </Button>
      ) : null}
    </div>
  );
}
