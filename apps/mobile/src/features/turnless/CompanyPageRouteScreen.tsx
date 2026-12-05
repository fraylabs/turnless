// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { CompanyDirectoryNotice } from "./CompanyDirectoryNotice";
import { useCompanyWorkspace } from "./CompanyWorkspace";
import { bookmarkKey, bookmarkRoute } from "./bookmarks";
import {
  COMPANY_PAGE_ROWS,
  companyProjectIds,
  PINNED_KIND_LABEL,
  pinnedRows,
  unreadBadge,
  type CompanyPageTarget,
} from "./turnlessShell";
import { useBookmarks } from "./useBookmarks";
import { useMeetingsSummary } from "./useMeetingsSummary";
import { useTurnlessCompany } from "./useTurnlessCompany";

const SUBTITLE: Record<CompanyPageTarget, string> = {
  Rules: "What the company decided",
  Search: "",
  Meetings: "Running now and earlier",
  Board: "Notes the characters sent everyone",
  Skills: "Each owner's skills, roles, the library",
  settings: "Accounts, folders, the vault's screens",
};

function Chevron() {
  return (
    <SymbolView name="chevron.right" size={13} tintColorClassName="accent-icon" type="monochrome" />
  );
}

/**
 * The company's own page (tap the company's name on the Company tab): Pinned projects and vault
 * screens, search, the company's rules, meetings with their unread count, messages, Skills and
 * Settings.
 */
export function CompanyPageRouteScreen({
  route,
}: StaticScreenProps<{ environmentId?: string } | undefined>) {
  const workspace = useCompanyWorkspace();
  const environmentId = route.params?.environmentId
    ? EnvironmentId.make(route.params.environmentId)
    : (workspace?.environmentId ?? null);
  return environmentId ? (
    <CompanyPage environmentId={environmentId} />
  ) : (
    <ScrollView contentInsetAdjustmentBehavior="automatic">
      <View className="p-4">
        <EmptyState
          title="No Turnless computer"
          detail="Pair a computer that runs Turnless to see your company's page."
        />
      </View>
    </ScrollView>
  );
}

function CompanyPage({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const company = useTurnlessCompany(environmentId);
  const { current } = company;
  const { bookmarks } = useBookmarks();
  const meetings = useMeetingsSummary(environmentId, companyProjectIds(current));
  const pinned = pinnedRows(bookmarks);

  const open = (target: CompanyPageTarget) => {
    if (target === "settings")
      navigation.navigate("SettingsSheet", {
        screen: "SettingsContent",
        params: { screen: "Settings" },
      });
    else navigation.navigate(target, { environmentId });
  };

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
    >
      <NativeStackScreenOptions
        optionsVersion={current?.name ?? ""}
        options={{ headerShown: true, title: current?.name ?? "Company" }}
      />
      <CompanyDirectoryNotice {...company} />
      <Pressable
        accessibilityRole="search"
        accessibilityLabel="Search everything the company wrote"
        onPress={() => open("Search")}
        className="m-4 flex-row items-center gap-2 rounded-xl bg-subtle px-3 py-3 active:opacity-70"
      >
        <SymbolView
          name="magnifyingglass"
          size={16}
          tintColorClassName="accent-icon"
          type="monochrome"
        />
        <Text className="text-base text-foreground-muted">Search everything the company wrote</Text>
      </Pressable>

      {pinned.length > 0 ? (
        <View className="mb-2">
          <Text
            accessibilityRole="header"
            className="px-5 pb-1.5 font-t3-bold text-xs text-foreground-muted"
          >
            PINNED
          </Text>
          <View className="mx-4 overflow-hidden rounded-[20px] border border-border bg-card">
            {pinned.map((bookmark, index) => (
              <Pressable
                key={bookmarkKey(bookmark)}
                accessibilityRole="button"
                accessibilityLabel={`${bookmark.label}, pinned ${PINNED_KIND_LABEL[bookmark.kind]}`}
                onPress={() => {
                  const target = bookmarkRoute(bookmark);
                  // The route shapes are built and tested in bookmarks.ts.
                  (navigation.navigate as (name: string, params: object) => void)(
                    target.name,
                    target.params,
                  );
                }}
                className={`flex-row items-center gap-3 px-4 py-3 active:opacity-70 ${index > 0 ? "border-t border-border-subtle" : ""}`}
              >
                <SymbolView
                  name="pin"
                  size={14}
                  tintColorClassName="accent-icon"
                  type="monochrome"
                />
                <Text numberOfLines={1} className="min-w-0 flex-1 text-base text-foreground">
                  {bookmark.label}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {PINNED_KIND_LABEL[bookmark.kind]}
                </Text>
                <Chevron />
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}

      <View className="mx-4 mt-2 overflow-hidden rounded-[20px] border border-border bg-card">
        {COMPANY_PAGE_ROWS.map((row, index) => {
          const badge = row.target === "Meetings" ? unreadBadge(meetings.unread) : "";
          return (
            <Pressable
              key={row.id}
              accessibilityRole="button"
              accessibilityLabel={badge ? `${row.title}, ${badge} unread` : row.title}
              onPress={() => open(row.target)}
              className={`flex-row items-center gap-3 px-4 py-3.5 active:opacity-70 ${index > 0 ? "border-t border-border-subtle" : ""}`}
            >
              <View className="min-w-0 flex-1">
                <Text className="font-t3-bold text-base text-foreground">{row.title}</Text>
                <Text className="text-sm text-foreground-muted">{SUBTITLE[row.target]}</Text>
              </View>
              {badge ? (
                <View
                  testID="meetings-unread"
                  className="min-w-[22px] items-center rounded-full bg-subtle px-2 py-0.5"
                >
                  <Text className="text-xs text-foreground-muted">{badge}</Text>
                </View>
              ) : null}
              <Chevron />
            </Pressable>
          );
        })}
      </View>
    </ScrollView>
  );
}
