import { describe, expect, it } from "vite-plus/test";

import { bookmarkKey } from "./bookmarks";
import {
  EXTENSION_LIMITS,
  EXTENSION_NEEDS_NEWER,
  EXTENSION_TOO_LARGE,
  EXTENSION_UNREADABLE,
  extensionScreenLabel,
  formAfterAction,
  formInput,
  formReady,
  parseActionReply,
  parseManifest,
  parseScreen,
} from "./extensionBlocks";

// Synthetic fixtures only; no real paths or values.
const addSecretScreen = {
  version: 1,
  title: "Add secret",
  blocks: [
    { type: "text", text: "Lands in /new/ for Infrastructure.", tone: "muted" },
    { type: "search", param: "q", placeholder: "Search paths" },
    {
      type: "list",
      items: [
        { title: "fixture/one", subtitle: "Fixture", open: { screen: "secret", params: { path: "fixture/one" } } },
        { title: "fixture/two" },
      ],
      empty: "Nothing yet.",
    },
    {
      type: "form",
      fields: [
        { name: "value", label: "Value", kind: "secret", required: true },
        { name: "note", label: "Note", kind: "multiline", placeholder: "Optional", max: 500 },
        { name: "label", label: "Label", kind: "text" },
      ],
      submit: { label: "Save", action: "add-secret" },
    },
    { type: "button", label: "Recent", open: { screen: "recent" } },
  ],
};

const parsed = (raw: unknown) => {
  const result = parseScreen(raw);
  if (!result.ok) throw new Error(result.reason);
  return result.value;
};

describe("extension block renderer", () => {
  it("reads each of the five block types", () => {
    const screen = parsed(addSecretScreen);
    expect(screen.title).toBe("Add secret");
    expect(screen.blocks.map((block) => block.type)).toEqual(["text", "search", "list", "form", "button"]);
    expect(screen.blocks[0]).toEqual({ type: "text", text: "Lands in /new/ for Infrastructure.", tone: "muted" });
    expect(screen.blocks[1]).toEqual({ type: "search", param: "q", placeholder: "Search paths" });
    expect(screen.blocks[2]).toEqual({
      type: "list",
      items: [
        { title: "fixture/one", subtitle: "Fixture", open: { screen: "secret", params: { path: "fixture/one" } } },
        { title: "fixture/two" },
      ],
      empty: "Nothing yet.",
    });
    const form = screen.blocks[3];
    expect(form?.type === "form" && form.fields.map((field) => [field.name, field.kind, field.max])).toEqual([
      ["value", "secret", 2000],
      ["note", "multiline", 500],
      ["label", "text", 2000],
    ]);
    expect(screen.blocks[4]).toEqual({ type: "button", label: "Recent", open: { screen: "recent" } });
  });

  it("skips unknown block types and anything that could carry HTML, URLs, images or scripts", () => {
    const screen = parsed({
      version: 1,
      title: "Mixed",
      blocks: [
        { type: "html", html: "<b>no</b>" },
        { type: "image", src: "https://example.invalid/x.png" },
        { type: "script", code: "alert(1)" },
        { type: "link", url: "https://example.invalid" },
        { type: "text", text: 42 },
        { type: "text", text: "kept", tone: "loud" },
        { type: "button", label: "Bad open", open: { url: "https://example.invalid" } },
        { type: "list", items: [{ title: "x", open: { screen: "Not An Id" } }] },
        { type: "form", fields: [{ name: "a", label: "A", kind: "file" }], submit: { label: "Go", action: "go" } },
        { type: "form", fields: [{ name: "a", label: "A", kind: "text" }, { name: "a", label: "B", kind: "text" }], submit: { label: "Go", action: "go" } },
        "text",
        null,
        { type: "text", text: "shown" },
      ],
    });
    expect(screen.blocks).toEqual([{ type: "text", text: "shown" }]);
  });

  it("refuses screens over the limits whole", () => {
    const text = (n: number) => Array.from({ length: n }, () => ({ type: "text", text: "x" }));
    expect(parseScreen({ version: 1, title: "Ok", blocks: text(EXTENSION_LIMITS.blocks) }).ok).toBe(true);
    expect(parseScreen({ version: 1, title: "Many", blocks: text(EXTENSION_LIMITS.blocks + 1) })).toEqual({
      ok: false,
      reason: EXTENSION_TOO_LARGE,
    });
    const items = (n: number) => Array.from({ length: n }, (_, i) => ({ title: `item ${i}` }));
    expect(parseScreen({ version: 1, title: "Ok", blocks: [{ type: "list", items: items(200) }] }).ok).toBe(true);
    expect(
      parseScreen({ version: 1, title: "Items", blocks: [{ type: "list", items: items(150) }, { type: "list", items: items(51) }] }),
    ).toEqual({ ok: false, reason: EXTENSION_TOO_LARGE });
    expect(parseScreen({ version: 1, title: "Ok", blocks: [{ type: "text", text: "a".repeat(2000) }] }).ok).toBe(true);
    expect(parseScreen({ version: 1, title: "Long", blocks: [{ type: "text", text: "a".repeat(2001) }] })).toEqual({
      ok: false,
      reason: EXTENSION_TOO_LARGE,
    });
    const big = Array.from({ length: 40 }, () => ({ type: "text", text: "é".repeat(1000) }));
    expect(parseScreen({ version: 1, title: "Bytes", blocks: big })).toEqual({ ok: false, reason: EXTENSION_TOO_LARGE });
    expect(parseScreen({ version: 1, blocks: [] })).toEqual({ ok: false, reason: EXTENSION_UNREADABLE });
    expect(parseScreen("not a screen")).toEqual({ ok: false, reason: EXTENSION_UNREADABLE });
  });

  it("caps a field's max at 65536, defaults it to 2000 and drops a bad max", () => {
    const screen = parsed({
      version: 1,
      title: "Max",
      blocks: [
        { type: "form", fields: [{ name: "a", label: "A", kind: "text", max: 99999 }], submit: { label: "Go", action: "go" } },
        { type: "form", fields: [{ name: "b", label: "B", kind: "text", max: 0 }], submit: { label: "Go", action: "go" } },
      ],
    });
    expect(screen.blocks).toHaveLength(1);
    const form = screen.blocks[0];
    expect(form?.type === "form" && form.fields[0]?.max).toBe(EXTENSION_LIMITS.input);
  });

  it("skips a newer version with a muted line and refuses a missing one", () => {
    expect(parsed({ version: 2, title: "Keys", blocks: [{ type: "html", html: "<b>later</b>" }] })).toEqual({
      title: "Keys",
      blocks: [{ type: "text", text: EXTENSION_NEEDS_NEWER, tone: "muted" }],
    });
    expect(parseScreen({ title: "Keys", blocks: [] })).toEqual({ ok: false, reason: EXTENSION_UNREADABLE });
    expect(parseScreen({ version: "1", title: "Keys", blocks: [] })).toEqual({ ok: false, reason: EXTENSION_UNREADABLE });
    expect(parseManifest({ version: 2, id: "actas", name: "ActAs", home: "keys", screens: [] })).toEqual({
      ok: false,
      reason: EXTENSION_NEEDS_NEWER,
    });
    expect(parseManifest({ id: "actas", name: "ActAs", home: "keys", screens: [] }).ok).toBe(false);
  });

  it("holds each param value to 200 characters", () => {
    const list = (id: string) => ({
      version: 1,
      title: "Keys",
      blocks: [{ type: "list", items: [{ title: "k", open: { screen: "key", params: { id } } }] }],
    });
    expect(parsed(list("p".repeat(200))).blocks).toHaveLength(1);
    expect(parsed(list("p".repeat(201))).blocks).toHaveLength(0);
  });

  it("reads ActAs's agreed Keys, Key and Add secret screens", () => {
    const keys = parsed({
      version: 1,
      title: "Keys",
      blocks: [
        { type: "search", param: "q", placeholder: "Search keys" },
        {
          type: "list",
          items: [{ title: "fixture-key", subtitle: "/fixture/fixture-key · Fixture", open: { screen: "key", params: { id: "res_fixture" } } }],
          empty: "No keys yet.",
        },
        { type: "button", label: "Add secret", open: { screen: "add-secret" } },
      ],
    });
    expect(keys.blocks.map((block) => block.type)).toEqual(["search", "list", "button"]);
    const list = keys.blocks[1];
    expect(list?.type === "list" && list.items[0]?.open).toEqual({ screen: "key", params: { id: "res_fixture" } });
    const key = parsed({
      version: 1,
      title: "Key",
      blocks: [
        { type: "text", text: "fixture-key" },
        { type: "text", text: "Path: /new/fixture · Unfiled", tone: "muted" },
      ],
    });
    expect(key.blocks).toHaveLength(2);
    const add = parsed({
      version: 1,
      title: "Add secret",
      blocks: [
        {
          type: "form",
          fields: [
            { name: "value", label: "Value", kind: "secret", required: true, max: 65536 },
            { name: "note", label: "Note", kind: "multiline", max: 500 },
          ],
          submit: { label: "Save", action: "add-secret" },
        },
      ],
    });
    const form = add.blocks[0];
    expect(form?.type === "form" && form.fields.map((field) => field.max)).toEqual([65536, 500]);
    expect(
      form?.type === "form" && formInput(form.fields, { value: "v".repeat(70000) }).value?.length,
    ).toBe(65536);
  });

  it("reads a manifest and names its screens under it", () => {
    const manifest = parseManifest({
      version: 1,
      id: "actas",
      name: "ActAs",
      home: "keys",
      screens: [
        { id: "keys", title: "Keys" },
        { id: "key", title: "Key" },
        { id: "add-secret", title: "Add secret" },
        { id: "Bad Id", title: "x" },
      ],
    });
    expect(manifest).toEqual({
      ok: true,
      value: {
        version: 1,
        id: "actas",
        name: "ActAs",
        home: "keys",
        screens: [
          { id: "keys", title: "Keys" },
          { id: "key", title: "Key" },
          { id: "add-secret", title: "Add secret" },
        ],
      },
    });
    expect(extensionScreenLabel("ActAs", "Add secret")).toBe("ActAs › Add secret");
    expect(parseManifest({ version: 1, id: "ActAs", name: "ActAs", home: "home", screens: [] }).ok).toBe(false);
  });
});

describe("extension forms", () => {
  const form = parsed(addSecretScreen).blocks[3];
  if (form?.type !== "form") throw new Error("fixture form missing");
  const typed = { value: "  synthetic-secret  ", note: "  a note  ", label: "x".repeat(2500) };

  it("sends secrets untrimmed, trims the rest and holds every value to its max", () => {
    expect(formInput(form.fields, typed)).toEqual({
      value: "  synthetic-secret  ",
      note: "a note",
      label: "x".repeat(2000),
    });
    expect(formReady(form.fields, {})).toBe(false);
    expect(formReady(form.fields, { value: "   " })).toBe(false);
    expect(formReady(form.fields, { value: "v" })).toBe(true);
  });

  it("clears the form on done, shows the message and opens the target", () => {
    expect(formAfterAction(typed, { outcome: "done", message: "Saved to /new/fixture." }, null)).toEqual({
      values: {},
      message: { tone: "success", text: "Saved to /new/fixture." },
      open: null,
    });
    expect(
      formAfterAction(typed, { outcome: "done", message: "Saved.", open: { screen: "recent" } }, null),
    ).toEqual({ values: {}, message: { tone: "success", text: "Saved." }, open: { screen: "recent" } });
    // ActAs's add-secret reply: show the message, clear the form, then open Keys.
    const reply = parseActionReply({ outcome: "done", message: "Saved to /new/fixture", open: { screen: "keys" } });
    expect(formAfterAction(typed, reply, null)).toEqual({
      values: {},
      message: { tone: "success", text: "Saved to /new/fixture" },
      open: { screen: "keys" },
    });
  });

  it("keeps every value on refused or any failure and says why", () => {
    expect(formAfterAction(typed, { outcome: "refused", message: "Path is taken." }, null)).toEqual({
      values: typed,
      message: { tone: "error", text: "Path is taken." },
      open: null,
    });
    expect(formAfterAction(typed, null, "That value is too long. (invalid_request)")).toEqual({
      values: typed,
      message: { tone: "error", text: "That value is too long. (invalid_request)" },
      open: null,
    });
    expect(formAfterAction(typed, null, null).values).toBe(typed);
    expect(formAfterAction(typed, null, null).message?.tone).toBe("error");
  });

  it("reads action replies strictly", () => {
    expect(parseActionReply({ outcome: "done", message: "ok" })).toEqual({ outcome: "done", message: "ok" });
    expect(parseActionReply({ outcome: "saved", message: "ok" })).toBe(null);
    expect(parseActionReply({ outcome: "done", message: "ok", open: { url: "https://example.invalid" } })).toBe(null);
  });

  it("never puts a secret into what's persisted: bookmarks hold the screen and search params only", () => {
    const after = formAfterAction(typed, { outcome: "done", message: "Saved." }, null);
    expect(JSON.stringify(after)).not.toContain("synthetic-secret");
    const key = bookmarkKey({
      kind: "extension",
      environmentId: "env-fixture",
      extension: "actas",
      screen: "add-secret",
      params: { q: "fixture" },
      label: "ActAs › Add secret",
    });
    expect(key).toBe("extension:env-fixture:actas:add-secret?q=fixture");
    expect(key).not.toContain("synthetic-secret");
  });
});
