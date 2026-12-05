// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";

export function CompanyDirectoryNotice(props: {
  readonly loading: boolean;
  readonly error: string | null;
  readonly refresh: () => Promise<void>;
  readonly retryLabel?: string;
}) {
  if (props.loading) {
    return <ActivityIndicator accessibilityLabel="Loading companies" className="p-6" />;
  }
  if (!props.error) return null;
  return (
    <View className="gap-2 p-4">
      <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
        {props.error}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.retryLabel ?? "Retry loading companies"}
        onPress={() => void props.refresh()}
      >
        <Text className="text-sm text-md-link">Try again</Text>
      </Pressable>
    </View>
  );
}

export function CompanyDirectoryContent({
  company,
  children,
}: {
  readonly company: Parameters<typeof CompanyDirectoryNotice>[0] & { readonly blocked: boolean };
  readonly children: ReactNode;
}) {
  return (
    <>
      <CompanyDirectoryNotice {...company} />
      {company.blocked ? null : children}
    </>
  );
}
