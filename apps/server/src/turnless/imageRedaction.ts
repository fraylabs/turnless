// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)

/** What replaces a removed image; the row and its text stay. */
export const IMAGE_PLACEHOLDER = "[Image removed]";

/**
 * Replace image content blocks in a tool result without copying their bytes to
 * a diagnostic. Callers must scope the result to an authorized activity.
 */
export function redactToolResultImages(value: unknown): { value: unknown; images: number } {
  let images = 0;
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (node === null || typeof node !== "object") return node;
    const item = node as Record<string, unknown>;
    if (item.type === "image") {
      images++;
      return { type: "text", text: IMAGE_PLACEHOLDER };
    }
    return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, visit(child)]));
  };
  return { value: visit(value), images };
}

/** True if the value holds an image block, anywhere inside it. */
export function containsImage(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(containsImage);
  if (!node || typeof node !== "object") return false;
  const item = node as Record<string, unknown>;
  return item.type === "image" || Object.values(item).some(containsImage);
}

/** True if an earlier purge left its placeholder block in this value. */
export function holdsImagePlaceholder(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(holdsImagePlaceholder);
  if (!node || typeof node !== "object") return false;
  const item = node as Record<string, unknown>;
  return (
    (item.type === "text" && item.text === IMAGE_PLACEHOLDER) ||
    Object.values(item).some(holdsImagePlaceholder)
  );
}

/** JSON with sorted keys, so two copies compare by value and not by key order. */
export function canonicalJson(value: unknown): string {
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (node === null || typeof node !== "object") return node;
    return Object.fromEntries(
      Object.entries(node as Record<string, unknown>)
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, visit(child)]),
    );
  };
  return JSON.stringify(visit(value));
}

/** The tool call an activity's payload belongs to, if it names one. */
export function toolCallIdOf(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const id = (payload as Record<string, unknown>).toolCallId;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * Redact one activity's two stored copies: the event payload (what replay
 * projects from) and the projection payload. Refuses a pair that is not the same
 * activity in the same thread, or whose copies differ before redaction, rather
 * than leave replay able to restore an image.
 */
export function redactActivityPair(
  eventPayload: unknown,
  projectionPayload: unknown,
  threadId: string,
  activityId: string,
): { eventPayload: unknown; projectionPayload: unknown; images: number } {
  if (!eventPayload || typeof eventPayload !== "object") throw new Error("Invalid event");
  const event = eventPayload as Record<string, unknown>;
  const activity = event.activity;
  if (event.threadId !== threadId || !activity || typeof activity !== "object")
    throw new Error("Event scope mismatch");
  const record = activity as Record<string, unknown>;
  if (record.id !== activityId || record.kind !== "tool.completed")
    throw new Error("Activity scope mismatch");
  // Compare originals before replacing images: two different images must not
  // be treated as matching merely because their placeholders are identical.
  if (canonicalJson(record.payload) !== canonicalJson(projectionPayload))
    throw new Error("Activity copies differ");
  const redacted = redactToolResultImages(record.payload);
  return {
    eventPayload: { ...event, activity: { ...record, payload: redacted.value } },
    projectionPayload: redacted.value,
    images: redacted.images,
  };
}
