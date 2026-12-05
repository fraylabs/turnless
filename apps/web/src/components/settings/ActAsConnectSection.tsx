import { useEffect, useState } from "react";
import { VAULT_ACCOUNT_REQUIRED, type DesktopBridge } from "@t3tools/contracts";
import { useTurnlessServiceAvailability } from "../../state/useTurnlessServiceAvailability";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function ActAsConnectSection() {
  const connect = window.desktopBridge?.connectActAs;
  const { data: availability, refresh } = useTurnlessServiceAvailability();
  const [status, setStatus] = useState<
    Awaited<ReturnType<NonNullable<DesktopBridge["connectActAs"]>>>
  >({ state: "disconnected", message: "Connect ActAs to manage agent access." });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!connect) return;
    let active = true;
    const read = () => {
      void connect("status")
        .then((value) => {
          if (active) setStatus(value);
        })
        .catch(() => {});
    };
    read();
    const timer = setInterval(read, 1500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [connect]);
  useEffect(() => {
    if (status.state === "connected") refresh();
  }, [status.state, refresh]);

  const pending = busy || status.state === "connecting" || status.state === "awaiting-consent";
  const missing = availability?.vaultAvailable === false && !pending;
  const showOutcome =
    status.state === "failed" || status.state === "cancelled" || status.state === "uncertain";
  if (!missing && (!connect || (availability === null && status.state === "disconnected")))
    return null;

  return (
    <SettingsSection title={missing ? "Vault" : "ActAs"}>
      <SettingsRow
        title="Agent accounts and access"
        description={
          missing ? (
            <>
              <span>{VAULT_ACCOUNT_REQUIRED}</span>
              {showOutcome ? <p>{status.message}</p> : null}
            </>
          ) : (
            <>
              <span>{status.message}</span>
              {status.userCode ? (
                <p>
                  Approval code: <code aria-label="ActAs approval code">{status.userCode}</code>
                </p>
              ) : null}
              {status.verificationUri ? <p>{status.verificationUri}</p> : null}
            </>
          )
        }
      >
        {pending && connect ? (
          <Button
            onClick={() => {
              void connect("cancel").then(setStatus);
            }}
          >
            Cancel
          </Button>
        ) : null}
        {connect ? (
          <Button
            disabled={pending || status.state === "uncertain"}
            onClick={() => {
              setBusy(true);
              void connect("start")
                .then(setStatus)
                .catch(() => setStatus({ state: "failed", message: "Could not connect ActAs." }))
                .finally(() => setBusy(false));
            }}
          >
            {pending
              ? "Connecting…"
              : status.state === "connected" && !missing
                ? "Reconnect ActAs"
                : "Connect ActAs"}
          </Button>
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}
