// @effect-diagnostics nodeBuiltinImport:off - the fixture verifies the real read-only SQLite boundary.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { BoardStore } from "@turnless/board-engine";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { make } from "./BoardViewService.ts";

// The installed workspace Effect beta lacks effect/Cron, which the production
// schedule release helper imports. Board file resolution tests do not exercise it.
vi.mock("../../../../turnless/modules/coordination/schedules.mjs", () => ({
  releaseDueSchedules: () => Promise.resolve(),
}));

const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function fixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "board-http-")),
  );
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "synthetic\n", {
    mode: 0o600,
  });
  const database = NodePath.join(root, "board.sqlite");
  const store = new BoardStore({ path: database });
  store.register([
    { id: "builder", title: "Builder" },
    { id: "operator", title: "Operator" },
  ]);
  store.post({
    id: "work",
    title: "Ship existing work",
    body: "[Artifact](https://example.com/build)",
    author: "operator",
    recipients: ["builder"],
    requestOwner: "builder",
  });
  store.post({
    id: "reply",
    title: "Checked",
    body: "**Done**",
    author: "builder",
    recipients: ["operator"],
    parentId: "work",
  });
  store.post({
    id: "news",
    title: "Announcement",
    body: "Read only",
    author: "operator",
    recipients: ["builder"],
    kind: "broadcast",
  });
  store.post({
    id: "old",
    title: "Archived",
    body: "Retained",
    author: "operator",
    recipients: ["builder"],
    archived: true,
  });
  store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  store.close();
  NodeFS.writeFileSync(
    NodePath.join(root, "board-view.json"),
    JSON.stringify({ version: "turnless.board-view.v1", database }),
    { mode: 0o600 },
  );
  return { root, database };
}

it.layer(NodeServices.layer)("BoardViewService", (it) => {
  it.effect("shares validated Board paths with heartbeat callers until cache expiry", () =>
    Effect.gen(function* () {
      const first = fixture();
      const second = fixture();
      let metadataCalls = 0;
      const fileSystem = yield* FileSystem.FileSystem;
      const measuredFileSystem = new Proxy(fileSystem, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver) as unknown;
          if (property !== "stat" && property !== "realPath" && property !== "exists") return value;
          return (...args: unknown[]) => {
            if (typeof args[0] === "string" && args[0].startsWith(first.root)) metadataCalls++;
            return (value as (...arguments_: ReadonlyArray<unknown>) => unknown).apply(
              target,
              args,
            );
          };
        },
      }) as FileSystem.FileSystem;
      try {
        const profile = NodePath.join(first.root, "board-view.json");
        const writeProfile = (database: string, projectId: string, title: string) => {
          NodeFS.writeFileSync(
            profile,
            JSON.stringify({
              version: "turnless.board-view.v2",
              projects: [{ projectId, title, database }],
            }),
            { mode: 0o600 },
          );
        };
        writeProfile(first.database, "first", "First");
        const service = yield* make(first.root).pipe(
          Effect.provideService(FileSystem.FileSystem, measuredFileSystem),
        );
        const expectedFirst = [{ projectId: "first", title: "First", database: first.database }];
        expect(yield* service.listProjects("heartbeat_internal")).toEqual(expectedFirst);
        const coldCalls = metadataCalls;
        expect(coldCalls).toBeGreaterThan(0);
        expect(yield* service.listProjects("heartbeat_internal")).toEqual(expectedFirst);
        expect(metadataCalls).toBe(coldCalls);

        writeProfile(second.database, "second", "Second");
        yield* TestClock.adjust(30_001);
        expect(yield* service.listProjects("heartbeat_internal")).toEqual([
          { projectId: "second", title: "Second", database: second.database },
        ]);
        expect(metadataCalls).toBeGreaterThan(coldCalls);
      } finally {
        NodeFS.rmSync(first.root, { recursive: true, force: true });
        NodeFS.rmSync(second.root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("reads only bounded legacy state without publishing reasons or changing its file", () =>
    Effect.gen(function* () {
      const { root } = fixture();
      try {
        const service = yield* make(root);
        // A missing delivery heartbeat is stalled.
        expect(yield* service.legacyDeliveryState).toBe("stalled");
        const file = NodePath.join(root, "coordination-status.json");
        for (const state of ["running", "idle", "stalled", "stopped", "PRIVATE-invalid"]) {
          const bytes = yield* encodeJsonString({
            state,
            reason: "PRIVATE",
            code: "PRIVATE",
            updatedAt: "PRIVATE",
          });
          NodeFS.writeFileSync(file, bytes, { mode: 0o600 });
          expect(yield* service.legacyDeliveryState).toBe(
            state === "PRIVATE-invalid" ? undefined : state,
          );
          expect(NodeFS.readFileSync(file, "utf8")).toBe(bytes);
        }
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("an empty company catalog exposes Board without creating unverified projects", () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "empty-board-view-")),
      );
      try {
        NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test", { mode: 0o600 });
        NodeFS.writeFileSync(
          NodePath.join(root, "board-view.json"),
          yield* encodeJsonString({ version: "turnless.board-view.v2", projects: [] }),
          { mode: 0o600 },
        );
        const service = yield* make(root);
        expect(yield* service.enabled).toBe(true);
        expect(yield* service.catalog).toEqual({ projects: [] });
        const unknown = yield* service.list({ projectId: "unknown" }).pipe(Effect.result);
        expect(unknown).toMatchObject({ _tag: "Failure", failure: { reason: "not_configured" } });
        expect(NodeFS.existsSync(NodePath.join(root, "boards"))).toBe(false);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
  it.effect(
    "selects only the attached project database and never falls back for unknown projects",
    () =>
      Effect.gen(function* () {
        const first = fixture(),
          second = fixture();
        try {
          const store = new BoardStore({ path: second.database });
          store.db
            .prepare("UPDATE revisions SET body=? WHERE message_id=?")
            .run("Second project only", "work");
          store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          store.close();
          NodeFS.writeFileSync(
            NodePath.join(first.root, "board-view.json"),
            yield* encodeJsonString({
              version: "turnless.board-view.v2",
              projects: [
                { projectId: "one", title: "One", database: first.database },
                { projectId: "two", title: "Two", database: second.database },
                { projectId: "shared", title: "Shared", database: first.database },
              ],
            }),
            { mode: 0o600 },
          );
          const before = [
            NodeFS.readFileSync(first.database),
            NodeFS.readFileSync(second.database),
          ];
          const service = yield* make(first.root);
          expect(yield* service.catalog).toEqual({
            projects: [
              { projectId: "one", title: "One" },
              { projectId: "two", title: "Two" },
              { projectId: "shared", title: "Shared" },
            ],
          });
          expect((yield* service.detail("work", "one")).message.body).toContain("Artifact");
          expect((yield* service.detail("work", "two")).message.body).toBe("Second project only");
          expect((yield* service.detail("work", "shared")).message.body).toContain("Artifact");
          expect((yield* service.list({ projectId: "two", search: "Second project" })).total).toBe(
            1,
          );
          expect((yield* service.list({ projectId: "one", search: "Second project" })).total).toBe(
            0,
          );
          expect((yield* service.list({ projectId: "unknown" }).pipe(Effect.flip)).reason).toBe(
            "not_configured",
          );
          expect((yield* service.detail("work").pipe(Effect.flip)).reason).toBe("not_configured");
          // The human snapshot reads every catalog project from its own attached database.
          const human = yield* service.humanRead(
            (projectId, store) =>
              [
                projectId,
                (
                  store.db.prepare("SELECT body FROM revisions WHERE message_id='work'").get() as {
                    body: string;
                  }
                ).body,
              ] as const,
          );
          expect(human.projects.map(({ projectId, value }) => [projectId, value?.[1]])).toEqual([
            ["one", expect.stringContaining("Artifact")],
            ["two", "Second project only"],
            ["shared", expect.stringContaining("Artifact")],
          ]);
          expect(yield* service.humanReadProject("two", store => (store.db.prepare("SELECT body FROM revisions WHERE message_id='work'").get() as {body:string}).body)).toBe("Second project only");
          expect((yield* service.humanReadProject("unknown", () => true).pipe(Effect.flip)).reason).toBe("not_configured");
          expect((yield* service.humanReadProject("one", store => store.db.prepare("DELETE FROM messages").run()).pipe(Effect.flip)).reason).toBe("invalid_configuration");
          expect(NodeFS.readFileSync(first.database)).toEqual(before[0]);
          expect(NodeFS.readFileSync(second.database)).toEqual(before[1]);
        } finally {
          NodeFS.rmSync(first.root, { recursive: true, force: true });
          NodeFS.rmSync(second.root, { recursive: true, force: true });
        }
      }),
  );
  it.effect("rechecks a replaced Board profile after the short catalog cache expires", () =>
    Effect.gen(function* () {
      const first = fixture();
      const second = fixture();
      try {
        const secondStore = new BoardStore({ path: second.database });
        secondStore.db
          .prepare("UPDATE revisions SET body=? WHERE message_id=?")
          .run("Replacement database", "work");
        secondStore.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        secondStore.close();

        const profile = NodePath.join(first.root, "board-view.json");
        const writeProfile = function* (database: string) {
          NodeFS.writeFileSync(
            profile,
            yield* encodeJsonString({
              version: "turnless.board-view.v2",
              projects: [{ projectId: "project", title: "Project", database }],
            }),
            { mode: 0o600 },
          );
        };
        yield* writeProfile(first.database);
        const service = yield* make(first.root);
        const readBody = () =>
          service.humanRead(
            (_projectId, store) =>
              (
                store.db.prepare("SELECT body FROM revisions WHERE message_id='work'").get() as {
                  body: string;
                }
              ).body,
          );

        expect((yield* readBody()).projects[0]?.value).toContain("Artifact");
        expect((yield* service.list({ projectId: "project", search: "Artifact" })).total).toBe(1);
        yield* writeProfile(second.database);
        expect((yield* service.list({ projectId: "project", search: "Replacement" })).total).toBe(
          0,
        );
        yield* TestClock.adjust(30_001);
        expect((yield* readBody()).projects[0]?.value).toBe("Replacement database");
        expect((yield* service.list({ projectId: "project", search: "Replacement" })).total).toBe(
          1,
        );
      } finally {
        NodeFS.rmSync(first.root, { recursive: true, force: true });
        NodeFS.rmSync(second.root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("omits meeting lines and delivery copies from the Messages list", () =>
    Effect.gen(function* () {
      const { root, database } = fixture();
      try {
        const store = new BoardStore({ path: database });
        store.post({ id: "meeting-line", title: "Meeting", body: "Discussion", author: "operator", recipients: ["builder"], metadata: { meeting: "room" } });
        store.post({ id: "turnless-meeting-copy:one", title: "Copy", body: "Discussion", author: "operator", recipients: ["builder"], metadata: { meeting: "room", meetingLine: "meeting-line" } });
        store.close();
        const service = yield* make(root);
        const list = yield* service.list({});
        expect(list.total).toBe(3);
        expect(list.posts.map(post => post.id)).not.toContain("meeting-line");
        expect(list.posts.map(post => post.id)).not.toContain("turnless-meeting-copy:one");
      } finally { NodeFS.rmSync(root, { recursive: true, force: true }); }
    }),
  );

  it.effect("projects the existing list and thread without changing the database", () =>
    Effect.gen(function* () {
      const { root, database } = fixture();
      try {
        const before = NodeFS.readFileSync(database);
        const service = yield* make(root);
        expect(Object.keys(service).sort()).toEqual([
          "catalog",
          "detail",
          "enabled",
          // Read-only: every catalog Board through the same read-only open as list/detail.
          "humanRead",
          "humanReadProject",
          // the user's To-do answers; list/detail below still never write.
          "humanWrite",
          "legacyDeliveryState",
          "list",
          "listProjects",
        ]);
        expect(yield* service.enabled).toBe(true);

        const listed = yield* service.list({ search: "Artifact", limit: 20 });
        expect(listed.total).toBe(1);
        expect(listed.posts[0]?.id).toBe("work");
        expect(listed.posts[0]).not.toHaveProperty("body");
        expect(listed.people.map(({ id }) => id)).toEqual(["builder", "operator"]);

        const announcements = yield* service.list({ announcementsOnly: true });
        expect(announcements.posts.map(({ id }) => id)).toEqual(["news"]);
        expect((yield* service.list({})).total).toBe(3);
        expect((yield* service.list({ includeArchived: true })).total).toBe(4);

        const detail = yield* service.detail("reply");
        expect(detail.message.id).toBe("work");
        expect(detail.message.body).toContain("Artifact");
        expect(detail.replies.map(({ id }) => id)).toEqual(["reply"]);
        expect(detail.replies[0]?.body).toBe("**Done**");
        expect(NodeFS.readFileSync(database)).toEqual(before);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("keeps ordinary T3 disabled without an explicit private binding", () =>
    Effect.gen(function* () {
      const service = yield* make(undefined);
      expect(yield* service.enabled).toBe(false);
      const error = yield* service.list().pipe(Effect.flip);
      expect(error.reason).toBe("not_configured");
    }),
  );

  it.effect("enables only when the profile has a usable database binding", () =>
    Effect.gen(function* () {
      const { root, database } = fixture();
      try {
        const profile = NodePath.join(root, "board-view.json");
        NodeFS.writeFileSync(
          profile,
          yield* encodeJsonString({
            version: "turnless.board-view.v1",
            database: `${database}.missing`,
          }),
          { mode: 0o600 },
        );
        expect(yield* (yield* make(root)).enabled).toBe(false);

        NodeFS.writeFileSync(
          profile,
          yield* encodeJsonString({
            version: "turnless.board-view.v2",
            projects: [
              { projectId: "missing", title: "Missing", database: `${database}.missing` },
              { projectId: "usable", title: "Usable", database },
            ],
          }),
          { mode: 0o600 },
        );
        expect(yield* (yield* make(root)).enabled).toBe(true);

        NodeFS.writeFileSync(
          profile,
          yield* encodeJsonString({
            version: "turnless.board-view.v2",
            projects: [
              { projectId: "first", title: "First", database: `${database}.missing` },
              { projectId: "second", title: "Second", database: `${database}.also-missing` },
            ],
          }),
          { mode: 0o600 },
        );
        expect(yield* (yield* make(root)).enabled).toBe(false);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("rejects a browser-readable profile and reports missing messages", () =>
    Effect.gen(function* () {
      const { root } = fixture();
      try {
        const profile = NodePath.join(root, "board-view.json");
        NodeFS.chmodSync(profile, 0o644);
        const unsafe = yield* make(root);
        expect(yield* unsafe.enabled).toBe(false);
        const unavailable = yield* unsafe.list().pipe(Effect.flip);
        expect(unavailable.reason).toBe("invalid_configuration");

        NodeFS.chmodSync(profile, 0o600);
        const service = yield* make(root);
        const missing = yield* service.detail("missing").pipe(Effect.flip);
        expect(missing.reason).toBe("message_not_found");
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
});
