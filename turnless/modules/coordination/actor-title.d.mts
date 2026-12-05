// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";

export function actorTitle(
  store: BoardStore,
  actor: string,
  names?: { storedName?: string; profileName?: string | undefined },
): string;
