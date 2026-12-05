/** Log a category and optional function name, never an error message or local path. */
export function reportUploadError(category: string, cause: unknown) {
  const name = cause instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(cause.name) ? cause.name : "Error";
  const prefix = cause instanceof Error ? String(cause) : "";
  const frame = cause instanceof Error && cause.stack?.startsWith(prefix) ? cause.stack.slice(prefix.length).split("\n").map((line) => line.match(/^\s*at ([A-Za-z_$][\w.$<>]*) \(/)?.[1]).find(Boolean) : undefined;
  process.emitWarning(`Browser upload ${category}: ${name}${frame ? ` at ${frame}` : ""}.`);
}
