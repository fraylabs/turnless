/** Canonical content binding shared by persistence, admission and delivery.
 * Internal item IDs and receipts belong in metadata, never in agent prose.
 */
export function inboxTaskPrompt(
  item: { readonly kind: "task" | "message"; readonly title: string | null; readonly text: string },
  fence: number,
): string {
  if (item.kind === "message") return item.text;
  const continuation =
    fence > 1
      ? "Continue the task you were working on. Check existing results before repeating any external action.\n\n"
      : "";
  return `${continuation}${item.title ? `${item.title}\n\n` : ""}${item.text}\n\nWhen this task is finished, use done with a short result.`;
}
