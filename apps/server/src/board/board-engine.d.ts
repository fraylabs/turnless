declare module "@turnless/board-engine" {
  export interface BoardMessage {
    readonly id: string;
    readonly title: string;
    readonly body: string;
    readonly author: string;
    readonly revision: number;
    readonly date: string;
    readonly updatedAt: string;
    readonly parentId: string | null;
    readonly requestOwner: string | null;
    readonly requestStatus: "open" | "in_progress" | "blocked" | "done";
    readonly archived: boolean;
    readonly kind: string;
    readonly path: string | null;
    readonly metadata: Readonly<Record<string, unknown>>;
    readonly recipients: ReadonlyArray<{ readonly id: string; readonly readRevision: number }>;
  }

  export interface BoardMessageSummary extends Omit<BoardMessage, "body" | "metadata"> {
    readonly metadata: Readonly<Record<string, unknown>>;
  }

  export interface BoardListResult {
    readonly total: number;
    readonly shown: number;
    readonly note: string;
    readonly posts: ReadonlyArray<BoardMessageSummary>;
  }

  export interface StatementRunResult {
    readonly changes: number;
  }

  interface Statement<Row> {
    get(...parameters: ReadonlyArray<unknown>): Row | undefined;
    all(...parameters: ReadonlyArray<unknown>): ReadonlyArray<Row>;
    run(...parameters: ReadonlyArray<unknown>): StatementRunResult;
  }

  interface BoardDatabase {
    prepare<Row>(sql: string): Statement<Row>;
    exec(sql: string): void;
  }

  export class BoardStore {
    /** Nested calls use SQLite savepoints in the vendored engine. */
    tx<A>(use: () => A): A;
    constructor(options: {
      readonly path: string;
      readonly clock?: () => number;
      readonly openExisting?: boolean;
      readonly readOnly?: boolean;
    });
    readonly db: BoardDatabase;
    get(id: string): BoardMessage;
    register(
      recipients: ReadonlyArray<{
        readonly id: string;
        readonly title: string;
        readonly routeId?: string;
        readonly archived?: boolean;
      }>,
      options?: { readonly replace?: boolean },
    ): void;
    resolveRecipient(id: string, options?: { readonly allowArchived?: boolean }): string;
    now(): number;
    post(input: {
      readonly id?: string;
      readonly title: string;
      readonly body: string;
      readonly author: string;
      readonly recipients: ReadonlyArray<string>;
      readonly parentId?: string;
      readonly requestOwner?: string;
      readonly kind?: string;
      readonly archived?: boolean;
      readonly metadata?: Readonly<Record<string, unknown>>;
    }): BoardMessage;
    read(
      id: string,
      options?: { readonly recipientId?: string; readonly revision?: number },
    ): BoardMessage;
    status(
      id: string,
      options: {
        readonly actor: string;
        readonly status: "open" | "in_progress" | "blocked" | "done";
        readonly owner?: string | null;
      },
    ): BoardMessage;
    list(options?: {
      readonly search?: string;
      readonly limit?: number;
      readonly recipientId?: string;
      readonly unread?: boolean;
      readonly includeArchived?: boolean;
    }): BoardListResult;
    close(): void;
  }

  export function openExistingBoardStore(options: {
    readonly path: string;
    readonly clock?: () => number;
    readonly readOnly?: boolean;
  }): BoardStore;
}
