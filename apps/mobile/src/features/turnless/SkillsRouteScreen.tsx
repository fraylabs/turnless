// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts";
import { useMemo } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { useEnvironmentServerConfig } from "../../state/entities";
import { harnessGroups, libraryRows, roleRows } from "./skillsModel";
import { useTurnlessHuman } from "./useTurnlessHuman";

function Section(props: { readonly title: string; readonly children: React.ReactNode }) {
  return (
    <View className="mt-4">
      <Text
        accessibilityRole="header"
        className="px-5 pb-1.5 font-t3-bold text-xs text-foreground-muted"
      >
        {props.title}
      </Text>
      <View className="mx-4 overflow-hidden rounded-[20px] border border-border bg-card">
        {props.children}
      </View>
    </View>
  );
}

function Row(props: { readonly title: string; readonly detail?: string; readonly first: boolean }) {
  return (
    <View className={`gap-0.5 px-4 py-3 ${props.first ? "" : "border-t border-border-subtle"}`}>
      <Text className="font-t3-bold text-base text-foreground">{props.title}</Text>
      {props.detail ? <Text className="text-sm text-foreground-muted">{props.detail}</Text> : null}
    </View>
  );
}

/**
 * Skills, read-only on the phone: Roles (who has each), the instruction library, and the skills
 * Codex and Claude report. They come from the paired Mac's settings and providers, as the
 * desktop's Skills page does.
 */
export function SkillsRouteScreen({ route }: StaticScreenProps<{ environmentId: string }>) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const insets = useSafeAreaInsets();
  const config = useEnvironmentServerConfig(environmentId);
  const { snapshot } = useTurnlessHuman(environmentId);
  const characterNames = useMemo(
    () =>
      new Map(
        (snapshot?.status === "ready" ? snapshot.agents : []).map(
          (agent) => [agent.threadId, agent.name] as const,
        ),
      ),
    [snapshot],
  );
  const inventory = config?.settings.skillInventory;
  const roles = inventory ? roleRows(inventory, characterNames) : [];
  const library = inventory ? libraryRows(inventory) : [];
  const harness = config ? harnessGroups(config.providers) : [];
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
    >
      {!config ? (
        <View className="p-4">
          <EmptyState
            title="Skills aren't available"
            detail="Turnless on your Mac hasn't sent them yet."
          />
        </View>
      ) : null}
      {config ? (
        <>
          <Section title="ROLES">
            {roles.length === 0 ? (
              <Row first title="No roles yet" />
            ) : (
              roles.map((role, index) => (
                <Row
                  key={role.id}
                  first={index === 0}
                  title={role.name}
                  detail={`${role.skillCount} ${role.skillCount === 1 ? "skill" : "skills"} · ${role.holders}`}
                />
              ))
            )}
          </Section>
          <Section title="LIBRARY">
            {library.length === 0 ? (
              <Row first title="No skills in the library yet" />
            ) : (
              library.map((copy, index) => (
                <Row key={copy.id} first={index === 0} title={copy.name} detail={copy.detail} />
              ))
            )}
          </Section>
          <Section title="FROM CODEX AND CLAUDE">
            {harness.length === 0 ? (
              <Row first title="No enabled harnesses or reported skills" />
            ) : (
              harness.map((group, groupIndex) => (
                <View
                  key={group.instanceId}
                  className={groupIndex > 0 ? "border-t border-border" : ""}
                >
                  <Row first title={group.title} detail={`${group.skills.length} reported`} />
                  {group.skills.map((skill) => (
                    <Row key={skill.key} first={false} title={skill.name} detail={skill.state} />
                  ))}
                </View>
              ))
            )}
          </Section>
          <Text className="px-5 pt-4 text-xs text-foreground-muted">
            Add, replace and import skills on your Mac.
          </Text>
        </>
      ) : null}
    </ScrollView>
  );
}
