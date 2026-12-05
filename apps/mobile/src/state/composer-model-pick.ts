/**
 * Threads whose model the user picked on this phone since app start. Only a pick
 * is sent to the server as the thread's model; a draft's stored model is not.
 * Restored queued messages keep their pick by calling `markComposerModelPicked`.
 */
const modelPickedThisSession = new Set<string>();

export function markComposerModelPicked(threadKey: string): void {
  modelPickedThisSession.add(threadKey);
}

export function hasComposerModelPicked(threadKey: string): boolean {
  return modelPickedThisSession.has(threadKey);
}
