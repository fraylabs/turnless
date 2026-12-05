// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { useBrowserCompanyId, useBrowserOwnerAction, useSidebarBrowser } from "./BrowserFeed";

export function UseThisPage({
  seat,
  site,
  onChanged,
}: {
  readonly seat: string;
  readonly site: string;
  readonly onChanged?: () => void;
}) {
  const companyId = useBrowserCompanyId();
  const execute = useBrowserOwnerAction();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <p className="text-xs text-muted-foreground">
        Taking over reloads the page. If a sign-in or face check is in progress, you’ll need to
        start that step again yourself.
      </p>
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setFailed(false);
          void execute({ action: "take-over", companyId, seat, site }).then((result) => {
            setBusy(false);
            setFailed(!result);
            onChanged?.();
          });
        }}
      >
        Use this page
      </Button>
      {failed ? (
        <p role="status" className="text-xs">
          Couldn’t take over. Try again shortly.
        </p>
      ) : null}
    </div>
  );
}

export function OwnerBrowserStrip() {
  const owner = useSidebarBrowser()?.owner;
  const execute = useBrowserOwnerAction();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!owner?.held) return null;
  return (
    <aside
      aria-label="Turnless browser handover"
      className="fixed inset-x-3 bottom-4 z-50 mx-auto flex w-fit flex-wrap items-center gap-3 rounded-lg border bg-card px-4 py-2 text-sm shadow-lg"
    >
      <p role="status">
        {owner.handBackFailed
          ? "The browser closed, but hand-back failed. Agents are paused."
          : "You have the browser. Agents are paused."}
      </p>
      <Button
        type="button"
        size="xs"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setFailed(false);
          void execute({ action: "hand-back" }).then((result) => {
            setBusy(false);
            setFailed(!result);
          });
        }}
      >
        {owner.handBackFailed ? "Retry hand-back" : "Hand back"}
      </Button>
      {failed && !owner.handBackFailed ? (
        <p role="status" className="text-xs">
          Couldn’t hand back. Try again shortly.
        </p>
      ) : null}
    </aside>
  );
}
