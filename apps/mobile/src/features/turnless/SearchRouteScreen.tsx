// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ThreadId, type TurnlessMemorySearchResult } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { useAtomCommand } from "../../state/use-atom-command";
import { relativeAge } from "./model";
import { SEARCH_KIND_LABEL, searchResultLines } from "./rulesModel";
import { CompanyDirectoryContent } from "./CompanyDirectoryNotice";
import { useTurnlessCompany } from "./useTurnlessCompany";
import { turnlessHumanEnvironment } from "./useTurnlessHuman";

const DEBOUNCE_MS = 300;

/** Search over everything the company wrote (`turnless.memory.search`): tasks, messages, decisions. */
export function SearchRouteScreen({ route }: StaticScreenProps<{ environmentId: string }>) {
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
        <CompanySearch
          key={JSON.stringify([environmentId, companyId])}
          environmentId={environmentId}
          companyId={companyId}
        />
      )}
    </CompanyDirectoryContent>
  );
}

function CompanySearch({
  environmentId,
  companyId,
}: {
  readonly environmentId: EnvironmentId;
  readonly companyId: string;
}) {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const search = useAtomCommand(turnlessHumanEnvironment.memorySearch, { reportFailure: false });
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ReadonlyArray<TurnlessMemorySearchResult> | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [nowMs] = useState(Date.now);
  useEffect(() => {
    const text = query.trim();
    if (text === "") {
      setBusy(false);
      setResults(null);
      setFailed(false);
      return;
    }
    let live = true;
    setBusy(true);
    const timer = setTimeout(async () => {
      const result = await search({
        environmentId,
        input: { query: text, companyId },
      });
      if (!live) return;
      setBusy(false);
      if (result._tag === "Success") {
        setResults(result.value.results);
        setFailed(false);
      } else setFailed(true);
    }, DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [companyId, environmentId, query, search]);
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
    >
      <View className="p-4">
        <TextInput
          autoFocus
          accessibilityLabel="Search everything the company wrote"
          placeholder="Search everything the company wrote"
          value={query}
          onChangeText={setQuery}
          returnKeyType="search"
          className="rounded-xl bg-subtle px-3 py-2.5 text-base text-foreground"
        />
      </View>
      {busy ? <ActivityIndicator className="p-4" /> : null}
      {failed ? (
        <Text accessibilityRole="alert" className="px-4 py-2 text-sm text-danger-foreground">
          The search couldn't run. Try again in a moment.
        </Text>
      ) : null}
      {results && results.length === 0 && !busy ? (
        <View className="p-4">
          <EmptyState
            variant="plain"
            title="No matches"
            detail="Nothing the company wrote matches that."
          />
        </View>
      ) : null}
      {results && results.length > 0 ? (
        <View className="mx-4 overflow-hidden rounded-[20px] border border-border bg-card">
          {results.map((result, index) => {
            const lines = searchResultLines(result);
            const threadId = result.threadId;
            return (
              <Pressable
                key={`${result.kind}:${result.id}`}
                accessibilityRole={threadId ? "button" : "text"}
                disabled={!threadId}
                onPress={() =>
                  threadId
                    ? navigation.navigate("Thread", {
                        environmentId,
                        threadId: ThreadId.make(threadId),
                      })
                    : undefined
                }
                className={`gap-0.5 px-4 py-3 active:opacity-70 ${index > 0 ? "border-t border-border-subtle" : ""}`}
              >
                <Text numberOfLines={2} className="font-t3-bold text-base text-foreground">
                  {lines.title}
                </Text>
                {lines.detail ? (
                  <Text numberOfLines={2} className="text-sm text-foreground-secondary">
                    {lines.detail}
                  </Text>
                ) : null}
                <Text className="text-xs text-foreground-muted">
                  {SEARCH_KIND_LABEL[result.kind]} · {relativeAge(result.date, nowMs)}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </ScrollView>
  );
}
