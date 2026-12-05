// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
export interface AgentAccess {
  projectId: string;
  actor: string;
  email?: string;
  resources: Array<{ reference: string; operations: string }>;
  technicalContact: string;
  expiresAt?: string;
}
export function validateAgentAccess(entries?: AgentAccess[]): AgentAccess[];
export function agentAccessFor(
  entries: AgentAccess[] | undefined,
  projectId: string,
  actor: string,
  now?: number,
): AgentAccess | null;
export function formatAgentAccess(row: AgentAccess | null | undefined): string;
