// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)

/** A named custody owner takes precedence over the company's configured vault seat. */
export const infrastructureSeat = (
  custodyOwner: string | undefined,
  vaultSeat?: string,
): string | undefined => custodyOwner ?? vaultSeat;
