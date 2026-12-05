// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
import type * as NodeSqlite from "node:sqlite";
export function assertTaskProjectsEnabled(
  db: NodeSqlite.DatabaseSync,
  source: string,
  target: string,
): void;
export function resolveTaskProject(
  store: BoardStore,
  scope: {
    projectId: string;
    attachedProjectIds?: ReadonlySet<string>;
    members: readonly { actor: string; projectId: string }[];
  },
  input: {
    command: string;
    owner?: string;
    id?: string;
    key?: string;
    parentId?: string;
  },
): string;
