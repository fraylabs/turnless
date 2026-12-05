// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ControlPillMenu } from "../../components/ControlPill";
import { cn } from "../../lib/cn";
import { COMPANY_TABS, type CompanyMenuItem, type CompanyTab } from "./turnlessShell";

export interface CompanyHeaderCounts {
  readonly characters: number;
  readonly agents: number;
  /** Characters waiting on you or stuck: the amber number on the Characters tab. */
  readonly attention: number;
}

/**
 * The top of the Company tab: the company's name (tap it for the company's own page, the small
 * arrow at its right for the company menu) and the three tabs Characters, Agents and Chats.
 */
export function CompanyHeader(props: {
  readonly name: string;
  readonly counts: CompanyHeaderCounts | null;
  readonly unread: boolean;
  readonly menu: ReadonlyArray<CompanyMenuItem>;
  readonly tab: CompanyTab;
  readonly onTab: (tab: CompanyTab) => void;
  readonly onOpenPage: () => void;
  readonly onMenuItem: (id: string) => void;
}) {
  const summary = props.counts
    ? `${props.counts.characters} characters · ${props.counts.agents} agents`
    : "";
  return (
    <View className="gap-3 px-4 pb-1 pt-2">
      <View className="flex-row items-center overflow-hidden rounded-2xl border border-border bg-card">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${props.name}, company page`}
          onPress={props.onOpenPage}
          className="min-w-0 flex-1 flex-row items-center gap-3 px-3 py-2.5 active:opacity-70"
        >
          <View>
            <View className="h-9 w-9 items-center justify-center rounded-lg bg-primary">
              <Text className="font-t3-bold text-base text-primary-foreground">
                {props.name.trim().slice(0, 1).toUpperCase() || "?"}
              </Text>
            </View>
            {props.unread ? (
              <View
                testID="company-unread-dot"
                className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full border border-card bg-foreground-muted"
              />
            ) : null}
          </View>
          <View className="min-w-0 flex-1">
            <Text numberOfLines={1} className="font-t3-bold text-base text-foreground">
              {props.name}
            </Text>
            {summary ? (
              <Text numberOfLines={1} className="text-xs text-foreground-muted">
                {summary} ›
              </Text>
            ) : null}
          </View>
        </Pressable>
        <View className="h-8 w-px bg-border" />
        <ControlPillMenu
          title="Company"
          actions={props.menu.map((item) => ({
            id: item.id,
            title: item.title,
            state: item.checked ? ("on" as const) : ("off" as const),
            attributes: { disabled: item.heading === true || item.disabled === true },
          }))}
          accessibilityLabel="Switch company"
          accessibilityRole="button"
          onPressAction={({ nativeEvent }) => props.onMenuItem(nativeEvent.event)}
        >
          <View className="h-full items-center justify-center px-4 py-3.5">
            <SymbolView
              name="chevron.down"
              size={15}
              tintColorClassName="accent-foreground"
              type="monochrome"
            />
          </View>
        </ControlPillMenu>
      </View>
      <View className="flex-row rounded-xl bg-subtle p-1" accessibilityRole="tablist">
        {COMPANY_TABS.map((entry) => {
          const selected = entry.tab === props.tab;
          const count =
            entry.tab === "characters"
              ? (props.counts?.attention ?? 0)
              : entry.tab === "agents"
                ? (props.counts?.agents ?? 0)
                : 0;
          return (
            <Pressable
              key={entry.tab}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              onPress={() => props.onTab(entry.tab)}
              className={cn(
                "flex-1 flex-row items-center justify-center gap-1.5 rounded-lg py-2",
                selected && "bg-card",
              )}
            >
              <Text
                className={cn(
                  "text-sm",
                  selected ? "font-t3-bold text-foreground" : "text-foreground-muted",
                )}
              >
                {entry.title}
              </Text>
              {count > 0 ? (
                <View
                  className="min-w-[18px] items-center rounded-full px-1.5"
                  style={{ backgroundColor: entry.tab === "characters" ? "#fde68a" : "#e9d5ff" }}
                >
                  <Text
                    className="text-2xs font-t3-bold"
                    style={{ color: entry.tab === "characters" ? "#b45309" : "#6d28d9" }}
                  >
                    {count}
                  </Text>
                </View>
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
