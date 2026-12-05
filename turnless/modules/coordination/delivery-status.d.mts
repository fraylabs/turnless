// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
export interface DeliveryStatus {
  state: "idle" | "running" | "stalled" | "stopped";
  reason: string | null;
  code?: string | null;
  updatedAt: string;
}
export function readDeliveryStatus(root: string | undefined): DeliveryStatus | undefined;
export function writeDeliveryStatus(root: string, problem: string | null): void;

export function recoverOwnedProjectDuties(input: {
  store: import("@turnless/board-engine").BoardStore;
  projectId: string;
  client: unknown;
}): Promise<{ schedules: unknown }>;
