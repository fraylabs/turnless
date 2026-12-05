import type { EnvironmentId, TurnlessRemoteAccessStatus } from "@t3tools/contracts";
import { useCallback, useEffect, useState } from "react";

import { turnlessMobileEnvironment } from "../../state/turnlessMobile";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { remoteAccessDescription } from "./TurnlessRemoteAccessRow.logic";

/** While the tunnel starts, check again this often. */
const STARTING_POLL_MS = 3_000;

/**
 * "Reach from anywhere": this Mac's named Cloudflare tunnel, provisioned by
 * relay.turnless.sh, so a paired phone works off the home network. No Cloudflare account.
 */
export function TurnlessRemoteAccessRow(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly onStatus: (status: TurnlessRemoteAccessStatus | null) => void;
}) {
  const read = useAtomCommand(turnlessMobileEnvironment.remoteAccess, { reportFailure: false });
  const write = useAtomCommand(turnlessMobileEnvironment.setRemoteAccess, { reportFailure: false });
  const unlink = useAtomCommand(turnlessMobileEnvironment.unlinkPhone, { reportFailure: false });
  const [status, setStatus] = useState<TurnlessRemoteAccessStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const { environmentId, onStatus } = props;

  const accept = useCallback(
    (next: TurnlessRemoteAccessStatus | null) => {
      setStatus(next);
      onStatus(next);
    },
    [onStatus],
  );
  const refresh = useCallback(async () => {
    const result = await read({ environmentId, input: {} });
    if (result._tag === "Success") accept(result.value);
  }, [accept, environmentId, read]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  // Polls while starting, and until the first read lands: opening settings before the
  // environment's socket connects fails that read, which would leave the switch disabled.
  useEffect(() => {
    if (status !== null && status.state !== "starting") return;
    const timer = setInterval(() => void refresh(), STARTING_POLL_MS);
    return () => clearInterval(timer);
  }, [refresh, status?.state]);

  const removePhone = async (phoneId: string) => {
    const result = await unlink({ environmentId, input: { phoneId } });
    if (result._tag === "Success") await refresh();
  };

  const toggle = async (enabled: boolean) => {
    setSaving(true);
    const result = await write({ environmentId, input: { enabled } });
    setSaving(false);
    if (result._tag === "Success") accept(result.value);
  };

  const description = remoteAccessDescription(status);

  return (
    <>
      <SettingsRow
        title={props.title}
        description={description}
        control={
          <Switch
            checked={status?.enabled ?? false}
            disabled={saving || status === null}
            onCheckedChange={(checked) => void toggle(checked)}
            aria-label="Reach this Mac from anywhere"
          />
        }
      />
      {status?.linkedPhoneIds.map((phoneId) => (
        <SettingsRow
          key={phoneId}
          title="iPhone linked"
          description="Signed in to the same Turnless account. Remove it to stop it reaching this Mac."
          control={
            <Button size="sm" variant="outline" onClick={() => void removePhone(phoneId)}>
              Remove
            </Button>
          }
        />
      ))}
    </>
  );
}
