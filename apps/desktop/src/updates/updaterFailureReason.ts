// Persist only recognized causes; upstream messages can contain paths or URLs.
export function updaterFailureReason(cause: unknown): string | null {
  const seen = new Set<object>();
  let current = cause;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    const error = current as { code?: unknown; message?: unknown; cause?: unknown };
    const message = typeof error.message === "string" ? error.message : "";
    if (
      error.code === "ENOSPC" ||
      /\bENOSPC\b|no space left on device|not enough (?:free |disk )?space/i.test(message)
    )
      return "Insufficient disk space (ENOSPC).";
    if (error.code === "EACCES" || error.code === "EPERM")
      return "Permission denied while installing the update.";
    if (error.code === "EROFS") return "The installation volume is read-only.";
    current = error.cause;
  }
  return null;
}
