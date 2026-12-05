// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
export const INTEGRATION_HEALTH: readonly ["working", "expiring", "failing"];
export interface IntegrationEntry {
  id: string;
  service: string;
  name: string;
  identity: string | null;
  account: string | null;
  purpose: string | null;
  health: "working" | "expiring" | "failing";
  expiresAt: string | null;
  lastUsedAt: string | null;
  cost: string | null;
  addedBy: string;
  updatedAt: string;
}
export function installIntegrationSchema(store: BoardStore): void;
export function normalizeIntegration(input: Record<string, unknown>): Record<string, unknown>;
export function putIntegration(
  store: BoardStore,
  principal: { projectId: string; actor: string; recoverySeat?: string },
  input: Record<string, unknown>,
): { entry: IntegrationEntry | null; todo: string | null };
export function listIntegrations(
  store: BoardStore,
  principal: { projectId: string },
): IntegrationEntry[];
