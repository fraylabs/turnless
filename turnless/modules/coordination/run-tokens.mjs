// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// The three parts of an agent run's tokens, kept beside its old single total:
// fresh input (Claude: input plus cache creation; Codex: input less its cached
// part), cache creation (a part of fresh input, when the driver reports it),
// cached input re-read, and output. A part its driver did not report is null,
// never 0, and the view says which ones are missing.

export const TOKEN_PART_KEYS = ["freshInput", "cacheCreation", "cachedInput", "output"];

const PART_LABELS = {
  freshInput: "fresh input",
  cacheCreation: "cache creation",
  cachedInput: "cached input",
  output: "output",
};

const count = (value) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;

/** The parts a driver's usage payload carries, or null when it carries none. */
export function tokenPartsOf(usage) {
  if (!usage || typeof usage !== "object") return null;
  const parts = {
    freshInput: count(usage.totalFreshInputTokens),
    cacheCreation: count(usage.totalCacheCreationInputTokens),
    cachedInput: count(usage.totalCachedInputTokens),
    output: count(usage.totalOutputTokens),
  };
  return TOKEN_PART_KEYS.some((key) => parts[key] !== null) ? parts : null;
}

/** What the parts add up to; they only grow, so the larger sum is the later one. */
export const tokenPartsSum = (parts) =>
  parts ? TOKEN_PART_KEYS.reduce((sum, key) => sum + (parts[key] ?? 0), 0) : 0;

/** {tokenParts, tokenPartsNote} for a run row; tokenParts is null when nothing was reported. */
export function tokenPartsView(row) {
  let parts = null;
  try {
    const parsed = row.token_parts ? JSON.parse(row.token_parts) : null;
    if (parsed && typeof parsed === "object")
      parts = Object.fromEntries(TOKEN_PART_KEYS.map((key) => [key, count(parsed[key])]));
  } catch {
    parts = null;
  }
  if (!parts || !TOKEN_PART_KEYS.some((key) => parts[key] !== null))
    return {
      tokenParts: null,
      tokenPartsNote: "Its driver has reported no split of its tokens for this run.",
    };
  const missing = TOKEN_PART_KEYS.filter((key) => parts[key] === null);
  return {
    tokenParts: parts,
    ...(missing.length > 0
      ? {
          tokenPartsNote: `Not reported by its driver: ${missing.map((key) => PART_LABELS[key]).join(", ")}. Cache creation is part of fresh input.`,
        }
      : { tokenPartsNote: "Cache creation is part of fresh input." }),
  };
}
