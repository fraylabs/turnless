import type { ExtensionParams } from "./extensionBlocks";

/**
 * What the user pins: a chat, a project or a vault screen, kept on the phone. One list,
 * newest first; no folders or sorting. An extension bookmark keeps only the screen and its open
 * params, never anything typed into a form.
 */
export type Bookmark =
  | {
      readonly kind: "chat";
      readonly environmentId: string;
      readonly threadId: string;
      readonly label: string;
    }
  | {
      readonly kind: "project";
      readonly environmentId: string;
      readonly projectKey: string;
      readonly label: string;
    }
  | {
      readonly kind: "extension";
      readonly environmentId: string;
      readonly extension: string;
      readonly screen: string;
      readonly params?: ExtensionParams;
      readonly label: string;
    };

const MAX_BOOKMARKS = 200;
const MAX_LABEL = 200;

export function bookmarkKey(bookmark: Bookmark): string {
  switch (bookmark.kind) {
    case "chat":
      return `chat:${bookmark.environmentId}:${bookmark.threadId}`;
    case "project":
      return `project:${bookmark.environmentId}:${bookmark.projectKey}`;
    case "extension": {
      const params = Object.entries(bookmark.params ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}=${value}`)
        .join("&");
      return `extension:${bookmark.environmentId}:${bookmark.extension}:${bookmark.screen}?${params}`;
    }
  }
}

export function isPinned(bookmarks: ReadonlyArray<Bookmark>, bookmark: Bookmark): boolean {
  const key = bookmarkKey(bookmark);
  return bookmarks.some((item) => bookmarkKey(item) === key);
}

/** Pin puts it first; unpin removes it. */
export function togglePin(bookmarks: ReadonlyArray<Bookmark>, bookmark: Bookmark): Bookmark[] {
  const key = bookmarkKey(bookmark);
  const rest = bookmarks.filter((item) => bookmarkKey(item) !== key);
  return rest.length === bookmarks.length ? [bookmark, ...rest].slice(0, MAX_BOOKMARKS) : rest;
}

const str = (value: unknown, max = MAX_LABEL): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

function stringRecord(value: unknown): value is ExtensionParams {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === "string" && item.length <= 2000)
  );
}

/** Drops anything stored that doesn't look like a bookmark. */
export function sanitizeBookmarks(value: unknown): Bookmark[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const bookmarks: Bookmark[] = [];
  for (const item of value.slice(0, MAX_BOOKMARKS)) {
    if (!item || typeof item !== "object" || !str(item.environmentId) || !str(item.label)) continue;
    let bookmark: Bookmark | null = null;
    if (item.kind === "chat" && str(item.threadId))
      bookmark = { kind: "chat", environmentId: item.environmentId, threadId: item.threadId, label: item.label };
    else if (item.kind === "project" && str(item.projectKey, 1000))
      bookmark = {
        kind: "project",
        environmentId: item.environmentId,
        projectKey: item.projectKey,
        label: item.label,
      };
    else if (
      item.kind === "extension" &&
      str(item.extension) &&
      str(item.screen) &&
      (item.params === undefined || stringRecord(item.params))
    )
      bookmark = {
        kind: "extension",
        environmentId: item.environmentId,
        extension: item.extension,
        screen: item.screen,
        ...(item.params && Object.keys(item.params).length ? { params: item.params } : {}),
        label: item.label,
      };
    if (!bookmark || seen.has(bookmarkKey(bookmark))) continue;
    seen.add(bookmarkKey(bookmark));
    bookmarks.push(bookmark);
  }
  return bookmarks;
}

/**
 * Where tapping a pin goes: the chat, the Chats tab on that project, or the vault screen. Pinned
 * projects and vault screens are listed under "Pinned" on the company page, pinned chats at the
 * top of the Chats tab.
 */
export function bookmarkRoute(bookmark: Bookmark) {
  switch (bookmark.kind) {
    case "chat":
      return {
        name: "Thread",
        params: { environmentId: bookmark.environmentId, threadId: bookmark.threadId },
      } as const;
    case "project":
      return {
        name: "Home",
        params: {
          screen: "Company",
          params: {
            screen: "CompanyHome",
            params: {
              tab: "chats",
              environmentId: bookmark.environmentId,
              projectKey: bookmark.projectKey,
            },
          },
        },
      } as const;
    case "extension":
      return {
        name: "Home",
        params: {
          screen: "Company",
          params: {
            screen: "ExtensionScreen",
            initial: false,
            params: {
              environmentId: bookmark.environmentId,
              extension: bookmark.extension,
              // The label reads "ActAs › Add secret"; the part before › is the extension's name.
              name: bookmark.label.split(" › ")[0] ?? bookmark.extension,
              screen: bookmark.screen,
              ...(bookmark.params ? { params: bookmark.params } : {}),
            },
          },
        },
      } as const;
  }
}
