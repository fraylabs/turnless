import type { TurnlessAccountSignInInput, TurnlessAccountSignInResult } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { emailSignInStep } from "./SidebarAccountButton.logic";

/**
 * Sign in on this Mac with an emailed code, the same way as on the phone: the address, then the six
 * digits. Returns null from `send` when the call itself failed.
 */
export function EmailSignInDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly send: (input: TurnlessAccountSignInInput) => Promise<TurnlessAccountSignInResult | null>;
  readonly onSignedIn: () => void;
}) {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    if (!props.open) return;
    setCode("");
    setCodeSent(false);
    setNote(null);
  }, [props.open]);

  const step = emailSignInStep({ email, code, codeSent, busy });

  const submit = async (input: TurnlessAccountSignInInput) => {
    setBusy(true);
    setNote(null);
    const result = await props.send(input);
    setBusy(false);
    if (result === null) setNote("Couldn't reach Turnless. Try again.");
    else if (result.signedIn) {
      props.onOpenChange(false);
      props.onSignedIn();
    } else if (result.codeSent) {
      setCodeSent(true);
      setCode("");
    } else setNote(result.reason ?? "Couldn't sign in to Turnless. Try again.");
  };

  const go = () => {
    if (!step.canSubmit) return;
    void submit(codeSent ? { method: "email", email, code } : { method: "email", email });
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => (busy ? undefined : props.onOpenChange(next))}
    >
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Sign in with email</DialogTitle>
          <DialogDescription>{step.description}</DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-3">
          <label className="grid gap-1.5">
            <span className="font-medium text-foreground text-xs">Email</span>
            <Input
              type="email"
              autoComplete="email"
              autoFocus={!codeSent}
              disabled={busy || codeSent}
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  go();
                }
              }}
            />
          </label>
          {codeSent ? (
            <label className="grid gap-1.5">
              <span className="font-medium text-foreground text-xs">Code</span>
              <Input
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                maxLength={7}
                disabled={busy}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    go();
                  }
                }}
              />
            </label>
          ) : null}
          {note ? <p className="text-destructive text-xs">{note}</p> : null}
        </DialogPanel>
        <DialogFooter>
          {codeSent ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void submit({ method: "email", email })}
            >
              Send a new code
            </Button>
          ) : null}
          <Button type="button" size="sm" disabled={!step.canSubmit} onClick={go}>
            {step.action}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
