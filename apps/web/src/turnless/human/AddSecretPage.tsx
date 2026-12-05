import {
  ADD_SECRET_KEEP,
  ADD_SECRET_NOT_SAVED,
  type AddSecretOutcome,
  addSecretAfterSave,
} from "@t3tools/client-runtime/state/turnless-mobile";
import { useState } from "react";
import { VAULT_ACCOUNT_REQUIRED } from "@t3tools/contracts";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { turnlessMobileEnvironment } from "../../state/turnlessMobile";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../../components/ui/button";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";

/**
 * Add a secret, as on the phone: paste a value and an optional note; it saves to ActAs
 * /new/ for the custody seat to file. The value goes one way and is cleared after a save.
 * Only a /new/ path counts as saved; anything else is "Not saved" and keeps the value to retry.
 * It opens from the Add secret button on the Inbox.
 */
export function AddSecretForm() {
  const environmentId = usePrimaryEnvironmentId();
  const add = useAtomCommand(turnlessMobileEnvironment.addSecret, { reportFailure: false });
  const [value, setValue] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<AddSecretOutcome | null>(null);

  async function save() {
    if (!value || saving || !environmentId) return;
    setSaving(true);
    setOutcome(null);
    const result = await add({
      environmentId,
      input: { value, ...(note.trim() ? { note: note.trim() } : {}) },
    });
    setSaving(false);
    const after = addSecretAfterSave(
      { value, note },
      result._tag === "Success" ? result.value : null,
    );
    setValue(after.value);
    setNote(after.note);
    setOutcome(after.outcome);
  }

  return (
    <div className="w-full px-6 pb-6">
      {outcome && !outcome.saved ? null : (
        <p className="text-sm leading-6 text-muted-foreground">
          It goes to ActAs on your Mac and lands in /new/. The vault seat files it.
        </p>
      )}
      <form
        className="mt-6 flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <Input
          type="password"
          autoComplete="off"
          aria-label="Secret value"
          placeholder="Paste the secret"
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <Input
          aria-label="Note"
          placeholder="Note (optional), e.g. Stripe live key"
          maxLength={500}
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
        <Button type="submit" disabled={!value || saving || !environmentId}>
          {saving ? "Saving…" : "Save"}
        </Button>
        {outcome?.saved ? (
          <p role="status" className="text-sm">
            {outcome.text}
          </p>
        ) : null}
        {outcome && !outcome.saved ? (
          <div
            role="alert"
            className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            <p className="font-semibold">{ADD_SECRET_NOT_SAVED}</p>
            <p className="mt-1">{outcome.reason}</p>
            <p className="mt-1">{ADD_SECRET_KEEP}</p>
          </div>
        ) : null}
      </form>
    </div>
  );
}

/** The Inbox's small Add secret button and the form it opens, for a secret nobody asked for. */
export function AddSecretButton({
  initiallyOpen = false,
  vaultAvailable,
}: {
  readonly initiallyOpen?: boolean;
  readonly vaultAvailable: boolean | undefined;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  if (vaultAvailable === undefined) return null;
  if (!vaultAvailable) return <span className="text-xs text-muted-foreground">{VAULT_ACCOUNT_REQUIRED}</span>;
  return (
    <>
      <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
        Add secret
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>Add secret</DialogTitle>
          </DialogHeader>
          <AddSecretForm />
        </DialogPopup>
      </Dialog>
    </>
  );
}
