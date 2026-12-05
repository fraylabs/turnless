import { useEffect, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type ServerProvider,
  type TurnlessProviderSetupState,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { withClaudeApiKeyProviderInstance } from "../../onboarding/claudeApiKey.logic";
import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
const failureText = (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : "Setup could not be confirmed. Try again.";
};
export function AccountSetup({
  environmentId,
  driver,
  provider,
  onChanged,
}: {
  environmentId: EnvironmentId;
  driver: "claudeAgent" | "codex";
  provider: ServerProvider | undefined;
  onChanged: () => Promise<void>;
}) {
  const setup = useAtomCommand(turnlessHumanEnvironment.setupProvider, { reportFailure: false });
  const saveSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const checkClaudeApiKey = useAtomCommand(turnlessHumanEnvironment.checkClaudeApiKey, {
    reportFailure: false,
  });
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const [state, setState] = useState<TurnlessProviderSetupState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [apiKeyMode, setApiKeyMode] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [apiKeyConnected, setApiKeyConnected] = useState(false);
  const [apiKeyRejected, setApiKeyRejected] = useState(false);
  const [apiKeyNotice, setApiKeyNotice] = useState<string | null>(null);
  const active = state?.phase === "working" || state?.phase === "waiting";
  const name = driver === "codex" ? "Codex" : "Claude";
  const ready = provider?.status === "ready" && provider.enabled && !apiKeyRejected;
  async function act(action: "install" | "signIn" | "cancel") {
    if (!provider || pending) return;
    setPending(true);
    setError(null);
    try {
      const result = await setup({
        environmentId,
        input: { instanceId: provider.instanceId, action },
      });
      if (result._tag === "Success") setState(result.value);
      else setError(failureText(result));
    } catch {
      setError("Could not start setup. Try again.");
    } finally {
      setPending(false);
    }
  }
  useEffect(() => {
    if (!provider || !active) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void setup({
        environmentId,
        input: { instanceId: provider.instanceId, action: "poll" },
      }).then((result) => {
        if (cancelled) return;
        if (result._tag !== "Success") {
          setError("Could not check setup progress. Cancel and try again.");
          return;
        }
        setState(result.value);
        if (result.value.phase === "succeeded") void onChanged();
      });
    }, 1_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [active, provider?.instanceId, environmentId, setup]);
  async function openSignIn() {
    if (!state?.authorizationUrl) return;
    try {
      await ensureLocalApi().shell.openExternal(state.authorizationUrl);
    } catch {
      setError("Could not open your browser. Try Open sign-in page again.");
    }
  }
  async function connectWithApiKey() {
    const key = apiKey.trim();
    if (!provider || !key || pending) return;
    if (!serverConfig) {
      setError("Claude's settings are still loading. Check accounts again and retry.");
      return;
    }
    setPending(true);
    setError(null);
    setApiKeyConnected(false);
    setApiKeyRejected(false);
    setApiKeyNotice("Checking this key with Anthropic…");
    try {
      const currentInstances = serverConfig.settings.providerInstances;
      const instanceWithApiKey = withClaudeApiKeyProviderInstance(
        currentInstances,
        provider.instanceId,
        serverConfig.settings.providers.claudeAgent,
        key,
      );
      if (!instanceWithApiKey) {
        setApiKeyNotice(null);
        setError("Claude's settings are unavailable. Check accounts again and retry.");
        return;
      }
      const saved = await saveSettings({
        environmentId,
        input: {
          patch: {
            providerInstances: {
              ...currentInstances,
              [provider.instanceId]: instanceWithApiKey,
            },
          },
        },
      });
      if (saved._tag !== "Success") {
        setApiKeyNotice(null);
        setError("Could not securely save this key. Try again.");
        return;
      }
      // Sensitive settings are stored by the settings service; clear the field before checking.
      setApiKey("");
      const checked = await checkClaudeApiKey({
        environmentId,
        input: { instanceId: provider.instanceId },
      });
      if (checked._tag !== "Success") {
        setApiKeyNotice(null);
        setError("Could not check this key with Anthropic. Check your connection and retry.");
        return;
      }
      if (checked.value.status === "connected") {
        setApiKeyConnected(true);
        setApiKeyRejected(false);
        setApiKeyMode(false);
        setApiKeyNotice("Connected. Anthropic accepted this API key.");
        void onChanged();
      } else if (checked.value.status === "rejected") {
        setApiKeyRejected(true);
        setApiKeyNotice(null);
        setError("Key rejected. Check the key and try again.");
      } else if (checked.value.status === "not-configured") {
        setApiKeyNotice(null);
        setError("The saved API key was unavailable to Claude. Save it again and retry.");
      } else {
        setApiKeyNotice(null);
        setError("Network error while checking the key. Check your connection and retry.");
      }
    } catch {
      setApiKeyNotice(null);
      setError("Could not securely connect Claude with this key. Try again.");
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="grid gap-2 rounded-lg border bg-background p-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium">{name}</h2>
        <span className="text-xs text-muted-foreground">
          {ready
            ? "Ready"
            : provider
              ? provider.installed
                ? "Sign-in needed"
                : "Not installed"
              : "Checking…"}
        </span>
      </div>
      <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
        {apiKeyNotice ?? (ready && !active
          ? provider?.auth.type === "apiKey" || apiKeyConnected
            ? "Your Claude API key is connected. You can use this account."
            : "Your login is available. You can use this account."
          : state?.message) ??
          (ready
            ? "Your login is available. You can use this account."
            : !provider
              ? "Checking this Mac for your login…"
              : !provider.enabled
                ? "This account is disabled. Enable it in Settings, then check accounts again."
                : !provider.installed
                  ? `Install ${driver === "claudeAgent" ? "Claude Code" : "Codex"} here to connect your subscription.`
                  : `Sign in to ${name} to use your subscription.`)}
      </p>
      {state?.authorizationUrl && (
        <Button size="sm" variant="outline" onClick={() => void openSignIn()}>
          Open sign-in page
        </Button>
      )}
      {!ready && provider?.enabled && (
        <div className="flex gap-2">
          {active ? (
            <Button size="sm" variant="ghost" disabled={pending} onClick={() => void act("cancel")}>
              Cancel
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => void act(provider.installed ? "signIn" : "install")}
            >
              {pending
                ? "Starting…"
                : provider.installed
                  ? driver === "claudeAgent"
                    ? "Sign in to Claude"
                    : "Sign in"
                  : driver === "claudeAgent"
                    ? "Install Claude Code"
                    : "Install Codex"}
            </Button>
          )}
          {driver === "claudeAgent" && !active && (
            <Button
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => {
                setError(null);
                setApiKeyNotice(null);
                setApiKeyMode((current) => !current);
              }}
            >
              Use an API key instead
            </Button>
          )}
        </div>
      )}
      {driver === "claudeAgent" && apiKeyMode && !ready && (
        <div className="grid gap-2">
          <label className="grid gap-1.5 text-sm">
            Anthropic API key
            <Input
              type="password"
              autoComplete="off"
              spellCheck={false}
              aria-label="Anthropic API key"
              value={apiKey}
              disabled={pending}
              onChange={(event) => {
                setApiKey(event.target.value);
                setApiKeyNotice(null);
                setError(null);
              }}
            />
          </label>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={pending || !apiKey.trim()}
              onClick={() => void connectWithApiKey()}
            >
              {pending ? "Checking credentials…" : "Check API key"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => {
                setApiKey("");
                setApiKeyMode(false);
                setApiKeyNotice(null);
                setError(null);
              }}
            >
              Cancel
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Stored securely for this Claude account. It won’t be shown again.
          </p>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
