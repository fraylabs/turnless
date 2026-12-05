import { CodexSubscriptionSettings } from "../components/settings/CodexSubscriptionSettings";
import { createFileRoute } from "@tanstack/react-router";
import { AccountPoolsPanel } from "../components/settings/AccountPoolsPanel";
import { AiAccountPresetsPanel } from "../components/settings/AiAccountPresetsPanel";
import { SettingsPageContainer } from "../components/settings/settingsLayout";

export const Route = createFileRoute("/settings/ai-accounts")({
  component: () => (
    <SettingsPageContainer width="wide">
      <AccountPoolsPanel />
      <CodexSubscriptionSettings />
      <AiAccountPresetsPanel />
    </SettingsPageContainer>
  ),
});
