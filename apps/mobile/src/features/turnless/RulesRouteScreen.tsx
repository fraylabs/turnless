// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, type TurnlessMemoryDecision } from "@t3tools/contracts";
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, Switch, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { useAtomCommand } from "../../state/use-atom-command";
import { decisionByline, visibleDecisions } from "./rulesModel";
import { relativeAge } from "./model";
import { CompanyDirectoryContent } from "./CompanyDirectoryNotice";
import { useTurnlessCompany } from "./useTurnlessCompany";
import { turnlessHumanEnvironment } from "./useTurnlessHuman";

/**
 * Rules the company follows: today's decisions, read-only (`turnless.memory.decisions`, the call
 * the desktop's Memory screen makes). The text and who decided are the same as there.
 */
export function RulesRouteScreen({ route }: StaticScreenProps<{ environmentId: string }>) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const company = useTurnlessCompany(environmentId);
  const companyId = company.current?.id;
  return (
    <CompanyDirectoryContent company={company}>
      {companyId === undefined ? (
        <EmptyState
          variant="plain"
          title="No company yet"
          detail="Choose a company to see what it wrote."
        />
      ) : (
        <CompanyRules
          key={JSON.stringify([environmentId, companyId])}
          environmentId={environmentId}
          companyId={companyId}
        />
      )}
    </CompanyDirectoryContent>
  );
}

function CompanyRules({
  environmentId,
  companyId,
}: {
  readonly environmentId: EnvironmentId;
  readonly companyId: string;
}) {
  const insets = useSafeAreaInsets();
  const read = useAtomCommand(turnlessHumanEnvironment.memoryDecisions, { reportFailure: false });
  const [decisions, setDecisions] = useState<ReadonlyArray<TurnlessMemoryDecision> | null>(null);
  const [failed, setFailed] = useState(false);
  const [pulling, setPulling] = useState(false);
  const [nowMs] = useState(Date.now);
  const [showReplaced, setShowReplaced] = useState(false);
  const [filter, setFilter] = useState("");
  const load = useCallback(async () => {
    const result = await read({
      environmentId,
      input: { includeSuperseded: true, companyId },
    });
    if (result._tag === "Success") {
      setDecisions(result.value.decisions);
      setFailed(false);
    } else setFailed(true);
  }, [companyId, environmentId, read]);
  useEffect(() => void load(), [load]);
  const rows = decisions ? visibleDecisions(decisions, showReplaced, filter) : [];
  const anyReplaced = decisions?.some((decision) => decision.supersededBy) ?? false;
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      refreshControl={
        <RefreshControl
          refreshing={pulling}
          onRefresh={() => {
            setPulling(true);
            void load().finally(() => setPulling(false));
          }}
        />
      }
    >
      <View className="gap-3 p-4">
        <TextInput
          accessibilityLabel="Filter rules"
          placeholder="Filter rules"
          value={filter}
          onChangeText={setFilter}
          className="rounded-xl bg-subtle px-3 py-2.5 text-base text-foreground"
        />
        {anyReplaced ? (
          <View className="flex-row items-center gap-2">
            <Switch value={showReplaced} onValueChange={setShowReplaced} />
            <Text className="text-sm text-foreground-muted">Show replaced rules</Text>
          </View>
        ) : null}
      </View>
      {decisions === null && !failed ? <ActivityIndicator className="p-6" /> : null}
      {failed ? (
        <Text accessibilityRole="alert" className="px-4 py-2 text-sm text-danger-foreground">
          The rules couldn't be read. Pull to try again.
        </Text>
      ) : null}
      {decisions && rows.length === 0 ? (
        <View className="p-4">
          <EmptyState
            variant="plain"
            title={filter.trim() ? "No rules match" : "No rules yet"}
            detail="When you or a character makes a call, it is saved here so the whole company follows it."
          />
        </View>
      ) : null}
      {rows.length > 0 ? (
        <View className="mx-4 overflow-hidden rounded-[20px] border border-border bg-card">
          {rows.map((decision, index) => (
            <View
              key={`${decision.scope}:${decision.id}`}
              className={`gap-1 px-4 py-3 ${index > 0 ? "border-t border-border-subtle" : ""} ${decision.supersededBy ? "opacity-60" : ""}`}
            >
              {decision.question ? (
                <Text className="text-xs text-foreground-muted">{decision.question}</Text>
              ) : null}
              <Text selectable className="text-base leading-snug text-foreground">
                {decision.text}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {decisionByline(decision)} · {relativeAge(decision.decidedAt, nowMs)}
                {decision.supersededBy ? " · Replaced" : ""}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </ScrollView>
  );
}
