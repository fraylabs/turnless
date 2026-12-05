// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/** A run's tokens in parts; null where its driver did not report that part. */
export interface RunTokenParts {
  readonly freshInput: number | null;
  readonly cacheCreation: number | null;
  readonly cachedInput: number | null;
  readonly output: number | null;
}
export const TOKEN_PART_KEYS: readonly (keyof RunTokenParts)[];
export function tokenPartsOf(usage: unknown): RunTokenParts | null;
export function tokenPartsSum(parts: RunTokenParts | null | undefined): number;
export function tokenPartsView(row: { token_parts?: string | null }): {
  tokenParts: RunTokenParts | null;
  tokenPartsNote: string;
};
