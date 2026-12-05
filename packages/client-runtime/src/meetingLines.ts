import type { TurnlessMeetingTranscriptResult } from "@t3tools/contracts";

type Line = Extract<TurnlessMeetingTranscriptResult, { status: "ready" }>["lines"][number];
export function lineMetadata(line: Line): { system?: string; lineId?: string } {
  try {
    const value: unknown = line.metadata ? JSON.parse(line.metadata) : null;
    return value && typeof value === "object"
      ? (value as { system?: string; lineId?: string })
      : {};
  } catch {
    return {};
  }
}
/** Decision receipts appear beside their source line, regardless of arrival time. */
export function transcriptLines(lines: readonly Line[]): readonly Line[] {
  const ids = new Set(lines.map((line) => line.message_id));
  const bySource = new Map<string, Line[]>();
  for (const line of lines) {
    const meta = lineMetadata(line);
    if (meta.system === "decision" && meta.lineId && ids.has(meta.lineId))
      bySource.set(meta.lineId, [...(bySource.get(meta.lineId) ?? []), line]);
  }
  return lines.flatMap((line) => {
    const meta = lineMetadata(line);
    if (meta.system === "decision" && meta.lineId && ids.has(meta.lineId)) return [];
    return [line, ...(bySource.get(line.message_id) ?? [])];
  });
}
export function startsRun(line: Line, previous: Line | undefined): boolean {
  if (
    !previous ||
    lineMetadata(line).system ||
    lineMetadata(previous).system ||
    previous.author !== line.author
  )
    return true;
  const elapsed = Date.parse(line.created_at) - Date.parse(previous.created_at);
  return !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= 600_000;
}
