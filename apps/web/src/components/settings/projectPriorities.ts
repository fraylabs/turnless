import type { ProviderProjectPriority } from "@t3tools/contracts";

export interface ParsedProjectPriorities {
  readonly entries: ReadonlyArray<ProviderProjectPriority>;
  /** Lines that were not `path = number`; they are dropped and the good lines kept. */
  readonly invalidLines: ReadonlyArray<string>;
}

/** Reads one `path = number` entry per line. Blank lines are skipped. */
export function parseProjectPriorities(text: string): ParsedProjectPriorities {
  const entries: ProviderProjectPriority[] = [];
  const invalidLines: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.length === 0) continue;
    // The last `=` separates the number, so a folder name may itself contain `=`.
    const separator = line.lastIndexOf("=");
    const path = separator === -1 ? "" : line.slice(0, separator).trim();
    const number = separator === -1 ? "" : line.slice(separator + 1).trim();
    const priority = number.length > 0 ? Number(number) : Number.NaN;
    if (path.length === 0 || !Number.isFinite(priority)) {
      invalidLines.push(line);
      continue;
    }
    entries.push({ path, priority });
  }
  return { entries, invalidLines };
}

/** Writes the stored entries back as one `path = number` line each. */
export function formatProjectPriorities(
  entries: ReadonlyArray<ProviderProjectPriority> | undefined,
): string {
  return (entries ?? []).map((entry) => `${entry.path} = ${entry.priority}`).join("\n");
}

/** Reads the stored list from a provider config, dropping anything malformed. */
export function readProjectPriorities(
  config: unknown,
  key: string,
): ReadonlyArray<ProviderProjectPriority> {
  if (config === null || typeof config !== "object") return [];
  const value = (config as Record<string, unknown>)[key];
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): ProviderProjectPriority[] => {
    if (item === null || typeof item !== "object") return [];
    const { path, priority } = item as Record<string, unknown>;
    return typeof path === "string" &&
      path.length > 0 &&
      typeof priority === "number" &&
      Number.isFinite(priority)
      ? [{ path, priority }]
      : [];
  });
}
