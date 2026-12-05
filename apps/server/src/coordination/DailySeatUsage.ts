/**
 * Per-seat daily alert. Only turns trigger it: provider-reported tokens include
 * cached context, so they are shown for information but never judged. The alert
 * never pauses a seat. Repeated provider snapshots are reduced to positive deltas
 * so polling the same snapshot cannot inflate the shown token total.
 */
export const DAILY_SEAT_TURN_LIMIT = 500;

export interface DailyUsageSnapshot {
  readonly day: string;
  readonly turns: number;
  readonly tokens: number;
  readonly alerted: boolean;
}

export interface TokenUsageSample {
  readonly totalProcessedTokens?: number | null;
  readonly lastUsedTokens?: number | null;
  readonly usedTokens?: number | null;
}

const nonNegativeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** A per-day delta from ordered snapshots, including providers without a cumulative total. */
export function observedTokensForDay(
  prior: TokenUsageSample | null,
  samples: ReadonlyArray<TokenUsageSample>,
): number {
  let previous = nonNegativeInt(prior?.totalProcessedTokens);
  let total = 0;
  for (const sample of samples) {
    const cumulative = nonNegativeInt(sample.totalProcessedTokens);
    if (cumulative !== undefined) {
      if (previous !== undefined && cumulative >= previous) {
        total += cumulative - previous;
      } else {
        total += nonNegativeInt(sample.lastUsedTokens) ?? nonNegativeInt(sample.usedTokens) ?? 0;
      }
      previous = cumulative;
    } else {
      total += nonNegativeInt(sample.lastUsedTokens) ?? nonNegativeInt(sample.usedTokens) ?? 0;
    }
  }
  return total;
}

export function isDailySeatUsageOverLimit(usage: Pick<DailyUsageSnapshot, "turns">): boolean {
  return usage.turns >= DAILY_SEAT_TURN_LIMIT;
}

export function dailyUsageSummary(
  day: string,
  turns: number,
  tokens: number,
): DailyUsageSnapshot {
  return { day, turns: Math.max(0, Math.floor(turns)), tokens: Math.max(0, Math.floor(tokens)), alerted: false };
}

export function nextDailyUsageSnapshot(
  previous: DailyUsageSnapshot | null,
  day: string,
  turns: number,
  tokens: number,
): DailyUsageSnapshot {
  const summary = dailyUsageSummary(day, turns, tokens);
  return {
    ...summary,
    alerted:
      (previous?.day === day && previous.alerted) ||
      isDailySeatUsageOverLimit(summary),
  };
}
