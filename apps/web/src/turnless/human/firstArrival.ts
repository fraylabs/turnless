/**
 * The first-run owner's entrance. The welcome dialog marks the new owner; its
 * sidebar row plays one arrival (slide in, then a bounce) and clears the mark.
 */
const KEY = "turnless:first-arrival";

export function markFirstArrival(threadId: string): void {
  try {
    sessionStorage.setItem(KEY, threadId);
  } catch {
    // No arrival animation is fine.
  }
}

/** True once for the marked agent, then never again. */
export function takeFirstArrival(threadId: string): boolean {
  try {
    if (sessionStorage.getItem(KEY) !== threadId) return false;
    sessionStorage.removeItem(KEY);
    return true;
  } catch {
    return false;
  }
}
