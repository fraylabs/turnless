/** Which company the desktop shows: pure rules, kept apart so they test alone. */

/**
 * Which company to show after a read. The poll keeps this window's own choice, so
 * another window's saved choice never moves it; a saved choice wins on first read
 * and when this window announces a change.
 */
export function nextCompanySelection(
  companies: readonly { readonly id: string }[],
  previous: string | null,
  saved: string | null,
  preferSaved: boolean,
): string | null {
  const order = preferSaved ? [saved, previous] : [previous, saved];
  return (
    order.find((id) => id !== null && companies.some((c) => c.id === id)) ??
    companies[0]?.id ??
    null
  );
}

/**
 * The company to switch to so the open chat shows under its own company, or null
 * when no switch is needed (no chat open, already there, or no company holds it).
 */
export function companyForOpenChat(
  companies: readonly { readonly id: string; readonly projectIds: readonly string[] }[],
  current: { readonly id: string; readonly projectIds: readonly string[] } | null,
  projectId: string | undefined,
): string | null {
  if (projectId === undefined || current === null) return null;
  if (current.projectIds.includes(projectId)) return null;
  return companies.find((c) => c.projectIds.includes(projectId))?.id ?? null;
}
