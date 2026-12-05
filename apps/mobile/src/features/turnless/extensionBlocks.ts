/**
 * Extension screens drawn natively (docs/turnless-extension-blocks.md). Everything an extension
 * sends is checked here before it reaches a component: unknown or malformed blocks are skipped,
 * and a screen over the limits is refused whole. Strings are plain text; there are no URLs.
 */

export const EXTENSION_LIMITS = {
  bytes: 64 * 1024,
  blocks: 50,
  items: 200,
  chars: 2000,
  screens: 50,
  /** Each param value, both ways. */
  param: 200,
  /** A form field's own max may go up to this (Add secret's value is 65536). */
  input: 65536,
} as const;

/** The block format version this Turnless reads; anything newer is skipped. */
export const EXTENSION_VERSION = 1;

const SCREEN_ID = /^[a-z][a-z0-9-]{0,63}$/;
const EXTENSION_ID = /^[a-z][a-z0-9-]{0,31}$/;
const FIELD_NAME = /^[a-z][a-zA-Z0-9_]{0,63}$/;

export type ExtensionParams = Readonly<Record<string, string>>;
export type ExtensionOpen = { readonly screen: string; readonly params?: ExtensionParams };
export type ExtensionTone = "muted" | "error" | "success";
export type ExtensionFieldKind = "text" | "secret" | "multiline";

export type ExtensionField = {
  readonly name: string;
  readonly label: string;
  readonly kind: ExtensionFieldKind;
  readonly placeholder?: string;
  readonly required?: boolean;
  readonly max?: number;
};

export type ExtensionBlock =
  | { readonly type: "text"; readonly text: string; readonly tone?: ExtensionTone }
  | { readonly type: "search"; readonly param: string; readonly placeholder?: string }
  | {
      readonly type: "list";
      readonly items: ReadonlyArray<{
        readonly title: string;
        readonly subtitle?: string;
        readonly open?: ExtensionOpen;
      }>;
      readonly empty?: string;
    }
  | {
      readonly type: "form";
      readonly fields: ReadonlyArray<ExtensionField>;
      readonly submit: { readonly label: string; readonly action: string };
    }
  | { readonly type: "button"; readonly label: string; readonly open: ExtensionOpen };

export type ExtensionScreen = { readonly title: string; readonly blocks: ReadonlyArray<ExtensionBlock> };

export type ExtensionManifest = {
  readonly version: number;
  readonly id: string;
  readonly name: string;
  readonly home: string;
  readonly screens: ReadonlyArray<{ readonly id: string; readonly title: string }>;
};

export type ExtensionActionReply = {
  readonly outcome: "done" | "refused";
  readonly message: string;
  readonly open?: ExtensionOpen;
};

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

export const EXTENSION_TOO_LARGE = "This screen is too large to show.";
export const EXTENSION_UNREADABLE = "This screen couldn't be read.";
export const EXTENSION_NEEDS_NEWER = "Needs a newer Turnless";

/** 1 for this Turnless, "newer" for a later version, null when it is missing or malformed. */
function readVersion(value: unknown): 1 | "newer" | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return null;
  return value > EXTENSION_VERSION ? "newer" : 1;
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string =>
  typeof value === "string" && value.length <= EXTENSION_LIMITS.chars;
const optionalText = (value: unknown) => value === undefined || text(value);

/** Every string anywhere in the value is at most 2000 characters. */
function stringsFit(value: unknown): boolean {
  if (typeof value === "string") return value.length <= EXTENSION_LIMITS.chars;
  if (Array.isArray(value)) return value.every(stringsFit);
  if (object(value)) return Object.entries(value).every(([key, item]) => stringsFit(key) && stringsFit(item));
  return true;
}

function utf8Bytes(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

export function parseParams(value: unknown): ExtensionParams | null {
  if (value === undefined) return {};
  if (!object(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > EXTENSION_LIMITS.blocks) return null;
  return entries.every(
    ([key, item]) => FIELD_NAME.test(key) && typeof item === "string" && item.length <= EXTENSION_LIMITS.param,
  )
    ? (value as ExtensionParams)
    : null;
}

export function parseOpen(value: unknown): ExtensionOpen | null {
  if (!object(value) || typeof value.screen !== "string" || !SCREEN_ID.test(value.screen)) return null;
  const params = parseParams(value.params);
  if (!params) return null;
  return Object.keys(params).length ? { screen: value.screen, params } : { screen: value.screen };
}

function parseField(value: unknown): ExtensionField | null {
  if (!object(value) || typeof value.name !== "string" || !FIELD_NAME.test(value.name) || !text(value.label))
    return null;
  if (value.kind !== "text" && value.kind !== "secret" && value.kind !== "multiline") return null;
  if (!optionalText(value.placeholder)) return null;
  if (value.required !== undefined && typeof value.required !== "boolean") return null;
  if (
    value.max !== undefined &&
    (typeof value.max !== "number" || !Number.isInteger(value.max) || value.max < 1)
  )
    return null;
  return {
    name: value.name,
    label: value.label,
    kind: value.kind,
    ...(value.placeholder === undefined ? {} : { placeholder: value.placeholder as string }),
    ...(value.required === true ? { required: true } : {}),
    max: Math.min((value.max as number | undefined) ?? EXTENSION_LIMITS.chars, EXTENSION_LIMITS.input),
  };
}

/** One block, or null to skip it (an unknown type or a shape that doesn't match). */
export function parseBlock(value: unknown): ExtensionBlock | null {
  if (!object(value)) return null;
  switch (value.type) {
    case "text":
      if (!text(value.text)) return null;
      if (value.tone !== undefined && value.tone !== "muted" && value.tone !== "error" && value.tone !== "success")
        return null;
      return { type: "text", text: value.text, ...(value.tone ? { tone: value.tone } : {}) };
    case "search":
      if (typeof value.param !== "string" || !FIELD_NAME.test(value.param) || !optionalText(value.placeholder))
        return null;
      return {
        type: "search",
        param: value.param,
        ...(value.placeholder === undefined ? {} : { placeholder: value.placeholder as string }),
      };
    case "list": {
      if (!Array.isArray(value.items) || !optionalText(value.empty)) return null;
      const items = [];
      for (const item of value.items) {
        if (!object(item) || !text(item.title) || !optionalText(item.subtitle)) return null;
        const open = item.open === undefined ? undefined : parseOpen(item.open);
        if (open === null) return null;
        items.push({
          title: item.title,
          ...(item.subtitle === undefined ? {} : { subtitle: item.subtitle as string }),
          ...(open ? { open } : {}),
        });
      }
      return { type: "list", items, ...(value.empty === undefined ? {} : { empty: value.empty as string }) };
    }
    case "form": {
      if (!Array.isArray(value.fields) || value.fields.length === 0 || !object(value.submit)) return null;
      const fields = value.fields.map(parseField);
      if (fields.some((field) => field === null)) return null;
      const names = new Set(fields.map((field) => field!.name));
      if (names.size !== fields.length) return null;
      const submit = value.submit;
      if (!text(submit.label) || typeof submit.action !== "string" || !SCREEN_ID.test(submit.action)) return null;
      return {
        type: "form",
        fields: fields as ExtensionField[],
        submit: { label: submit.label, action: submit.action },
      };
    }
    case "button": {
      const open = parseOpen(value.open);
      if (!text(value.label) || !open) return null;
      return { type: "button", label: value.label, open };
    }
    default:
      return null;
  }
}

/** A screen within the limits, with unknown or malformed blocks skipped. */
export function parseScreen(raw: unknown): Parsed<ExtensionScreen> {
  let json: string;
  try {
    json = JSON.stringify(raw) ?? "";
  } catch {
    return { ok: false, reason: EXTENSION_UNREADABLE };
  }
  if (utf8Bytes(json) > EXTENSION_LIMITS.bytes) return { ok: false, reason: EXTENSION_TOO_LARGE };
  if (!object(raw)) return { ok: false, reason: EXTENSION_UNREADABLE };
  const version = readVersion(raw.version);
  if (version === "newer")
    return {
      ok: true,
      value: {
        title: text(raw.title) ? raw.title : "",
        blocks: [{ type: "text", text: EXTENSION_NEEDS_NEWER, tone: "muted" }],
      },
    };
  if (version === null || !text(raw.title) || !Array.isArray(raw.blocks))
    return { ok: false, reason: EXTENSION_UNREADABLE };
  if (raw.blocks.length > EXTENSION_LIMITS.blocks || !stringsFit(raw))
    return { ok: false, reason: EXTENSION_TOO_LARGE };
  const items = raw.blocks.reduce<number>(
    (sum, block) => sum + (object(block) && Array.isArray(block.items) ? block.items.length : 0),
    0,
  );
  if (items > EXTENSION_LIMITS.items) return { ok: false, reason: EXTENSION_TOO_LARGE };
  const blocks = raw.blocks.flatMap((block) => {
    const parsed = parseBlock(block);
    return parsed ? [parsed] : [];
  });
  return { ok: true, value: { title: raw.title, blocks } };
}

export function parseManifest(raw: unknown): Parsed<ExtensionManifest> {
  const version = object(raw) ? readVersion(raw.version) : null;
  if (version === "newer") return { ok: false, reason: EXTENSION_NEEDS_NEWER };
  if (
    !object(raw) ||
    version === null ||
    typeof raw.id !== "string" ||
    !EXTENSION_ID.test(raw.id) ||
    typeof raw.name !== "string" ||
    raw.name.length === 0 ||
    raw.name.length > 40 ||
    typeof raw.home !== "string" ||
    !SCREEN_ID.test(raw.home) ||
    !Array.isArray(raw.screens) ||
    raw.screens.length > EXTENSION_LIMITS.screens
  )
    return { ok: false, reason: "ActAs sent an extension Turnless can't read." };
  const screens = raw.screens.flatMap((screen) =>
    object(screen) && typeof screen.id === "string" && SCREEN_ID.test(screen.id) && text(screen.title)
      ? [{ id: screen.id, title: screen.title }]
      : [],
  );
  return { ok: true, value: { version, id: raw.id, name: raw.name, home: raw.home, screens } };
}

export function parseActionReply(raw: unknown): ExtensionActionReply | null {
  if (!object(raw) || (raw.outcome !== "done" && raw.outcome !== "refused") || !text(raw.message)) return null;
  const open = raw.open === undefined ? undefined : parseOpen(raw.open);
  if (open === null) return null;
  return { outcome: raw.outcome, message: raw.message, ...(open ? { open } : {}) };
}

/** The title an extension screen is known by, e.g. "ActAs › Add secret". */
export function extensionScreenLabel(extensionName: string, screenTitle: string): string {
  return `${extensionName} › ${screenTitle}`;
}

export type FormValues = Readonly<Record<string, string>>;

/** The input an action sends: every field's value, trimmed only for non-secret fields. */
export function formInput(fields: ReadonlyArray<ExtensionField>, values: FormValues): Record<string, string> {
  return Object.fromEntries(
    fields.map((field) => {
      const value = (values[field.name] ?? "").slice(0, field.max ?? EXTENSION_LIMITS.chars);
      return [field.name, field.kind === "secret" ? value : value.trim()];
    }),
  );
}

export function formReady(fields: ReadonlyArray<ExtensionField>, values: FormValues): boolean {
  return fields.every((field) => !field.required || (values[field.name] ?? "").trim().length > 0);
}

export type FormAfterAction = {
  readonly values: FormValues;
  readonly message: { readonly tone: "success" | "error"; readonly text: string } | null;
  readonly open: ExtensionOpen | null;
};

/**
 * What a form shows after its action: done clears every field, shows the message and then opens
 * the target if any; refused or any failure keeps the values and shows why, as Add secret does.
 */
export function formAfterAction(
  values: FormValues,
  reply: ExtensionActionReply | null,
  failure: string | null,
): FormAfterAction {
  if (reply?.outcome === "done")
    return {
      values: {},
      message: { tone: "success", text: reply.message },
      open: reply.open ?? null,
    };
  const reason = reply?.message.trim() || failure || "It wasn't saved.";
  return { values, message: { tone: "error", text: reason }, open: null };
}
