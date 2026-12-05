import type { ModelSelection, ThreadId } from "@t3tools/contracts";

export function resolveThreadMetadataUpdateForNextTurn(input: {
  threadId: ThreadId;
  currentModelSelection: ModelSelection;
  nextModelSelection?: ModelSelection;
  currentBranch: string | null;
  nextBranch?: string;
}): {
  modelSelection?: ModelSelection;
  modelChangeGuard?: { sourceThreadId: ThreadId; expectedModelSelection: ModelSelection };
  branch?: string;
  worktreePath?: null;
} | null {
  const nextModelSelection = input.nextModelSelection;
  const modelSelectionChanged =
    nextModelSelection !== undefined &&
    (nextModelSelection.model !== input.currentModelSelection.model ||
      nextModelSelection.instanceId !== input.currentModelSelection.instanceId ||
      JSON.stringify(nextModelSelection.options ?? null) !==
        JSON.stringify(input.currentModelSelection.options ?? null));
  const branchChanged = input.nextBranch !== undefined && input.nextBranch !== input.currentBranch;
  if (!modelSelectionChanged && !branchChanged) {
    return null;
  }
  return {
    ...(modelSelectionChanged
      ? {
          modelSelection: nextModelSelection,
          modelChangeGuard: {
            sourceThreadId: input.threadId,
            expectedModelSelection: input.currentModelSelection,
          },
        }
      : {}),
    ...(branchChanged ? { branch: input.nextBranch, worktreePath: null } : {}),
  };
}

/** Keep the public server refusal visible in the sending thread's error panel. */
export function threadSettingsErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}
