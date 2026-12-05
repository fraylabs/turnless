export function projectGroupTitleNeedsUpdate(
  memberTitles: ReadonlyArray<string>,
  nextTitle: string,
  wasEdited: boolean,
): boolean {
  return wasEdited && memberTitles.some((title) => title !== nextTitle);
}

/** Remount account-scope form state when a cached or saved project scope is replaced. */
export function projectAccountScopeStateKey(
  members: ReadonlyArray<{
    readonly allowedProviderInstanceIds?: ReadonlyArray<string> | null | undefined;
  }>,
): string {
  return JSON.stringify(members.map((member) => member.allowedProviderInstanceIds ?? null));
}
