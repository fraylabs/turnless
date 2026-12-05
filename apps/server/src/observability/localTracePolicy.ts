import type { LocalSpanSummary } from "@t3tools/shared/observability";

/** Keep request latency and failures locally; successful internal spans are noise.
 * T3_TRACE_VERBOSE=1 restores full local spans for an explicit diagnostic run.
 * Remote OTLP export is unaffected. This does not reduce the underlying workload.
 */
/** Spans that are records rather than timings: they last no time by design. */
const RECORDS = new Set([
  // Fixed stage/outcome and process-local probe ID only; no provider data.
  "claude.capacity.stage",
  "claude.session-directory.startup",
  "turnless.event-loop-delay",
  // One per event-loop freeze of 2 s or more: duration and the stacks that held it.
  "turnless.loop-freeze",
  "turnless.slow-turn-start",
  // One per synchronous SQLite statement of 500 ms or more: its first 120 chars, rows, ms.
  "turnless.slow-sql",
  "provider.session.fingerprint",
  // One per Add secret attempt: outcome, HTTP status and ActAs's code only.
  "turnless.secrets.add",
  // One per extension call: extension, screen and action ids, outcome, HTTP status and code only.
  "turnless.extension",
  // One per preview automation answer that arrived after the broker gave up (issue #14).
  "preview.automation.late-answer",
]);

/** Any internal span this slow is kept, so a blocking step names itself (issue #14). */
export const SLOW_SPAN_MS = 1000;

export function makeLocalTracePolicy(verbose: boolean) {
  return (span: LocalSpanSummary): boolean =>
    verbose ||
    span.failed ||
    !Number.isFinite(span.durationMs) ||
    span.durationMs < 0 ||
    // Request spans stay, so phone and RPC latency remains measurable from the file.
    span.name.startsWith("ws.rpc.") ||
    span.name === "turnless.human.snapshot" ||
    span.name.startsWith("environment.board.") ||
    span.name.startsWith("http.server") ||
    // One per MCP tool call: tool, Board command, thread, result size; no arguments.
    span.name === "mcp.tool.call" ||
    span.name === "turnless.secret.deliver" ||
    span.name === "turnless.secret.shape" ||
    span.durationMs >= SLOW_SPAN_MS ||
    // Usage background scans outlive request spans. Retain their bounded,
    // counts-only phases so an interrupted poll is not mistaken for a lost scan.
    [
      "UsageService.scanSummary",
      "UsageService.instanceSummary",
      "UsageService.loadScanCache",
      "UsageService.collectDirs",
      "UsageService.persistScanCache",
    ].includes(span.name) ||
    span.name.startsWith("UsageService.readProvider.") ||
    RECORDS.has(span.name);
}
