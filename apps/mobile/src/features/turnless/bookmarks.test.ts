import { describe, expect, it } from "vite-plus/test";

import { bookmarkKey, bookmarkRoute, isPinned, sanitizeBookmarks, togglePin, type Bookmark } from "./bookmarks";

const chat: Bookmark = { kind: "chat", environmentId: "env-fixture", threadId: "thread-1", label: "Fixture chat" };
const project: Bookmark = { kind: "project", environmentId: "env-fixture", projectKey: "project-1", label: "Fixture project" };
const screen: Bookmark = {
  kind: "extension",
  environmentId: "env-fixture",
  extension: "actas",
  screen: "add-secret",
  params: { b: "2", a: "1" },
  label: "ActAs › Add secret",
};

describe("bookmarks", () => {
  it("pins newest first and unpins with the same button", () => {
    let list = togglePin([], chat);
    list = togglePin(list, project);
    expect(list).toEqual([project, chat]);
    expect(isPinned(list, chat)).toBe(true);
    list = togglePin(list, { ...chat, label: "Renamed" });
    expect(list).toEqual([project]);
    expect(isPinned(list, chat)).toBe(false);
  });

  it("treats an extension screen with the same params in any order as one bookmark", () => {
    const list = togglePin([], screen);
    expect(isPinned(list, { ...screen, params: { a: "1", b: "2" } })).toBe(true);
    expect(isPinned(list, { ...screen, params: { a: "1" } })).toBe(false);
    expect(bookmarkKey(screen)).toBe("extension:env-fixture:actas:add-secret?a=1&b=2");
  });

  it("keeps only well-formed stored bookmarks, once each", () => {
    expect(
      sanitizeBookmarks([
        chat,
        chat,
        project,
        screen,
        { kind: "folder", environmentId: "env-fixture", label: "x" },
        { kind: "chat", environmentId: "env-fixture", label: "No thread" },
        { ...screen, params: { a: 1 } },
        null,
      ]),
    ).toEqual([chat, project, screen]);
    expect(sanitizeBookmarks("nope")).toEqual([]);
  });

  it("opens a chat, the Chats tab on a project, or the vault screen", () => {
    expect(bookmarkRoute(chat)).toEqual({
      name: "Thread",
      params: { environmentId: "env-fixture", threadId: "thread-1" },
    });
    expect(bookmarkRoute(project)).toEqual({
      name: "Home",
      params: {
        screen: "Company",
        params: {
          screen: "CompanyHome",
          params: { tab: "chats", environmentId: "env-fixture", projectKey: "project-1" },
        },
      },
    });
    expect(bookmarkRoute(screen)).toEqual({
      name: "Home",
      params: {
        screen: "Company",
        params: {
          screen: "ExtensionScreen",
          initial: false,
          params: {
            environmentId: "env-fixture",
            extension: "actas",
            name: "ActAs",
            screen: "add-secret",
            params: { b: "2", a: "1" },
          },
        },
      },
    });
  });
});
