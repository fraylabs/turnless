type LoginValue = Record<string, unknown>;
type CardValue = Record<string, string>;

const CARD_REQUIRED = ["cardholder", "number", "expiryMonth", "expiryYear", "label"];
const CARD_FIELDS = new Set([...CARD_REQUIRED, "cvc"]);
// The card's own fields, all strings; ActAs validates the card itself. Never names a value.
const cardShape = (value: unknown): value is CardValue =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).every(key => CARD_FIELDS.has(key)) &&
  CARD_REQUIRED.every(key => Object.hasOwn(value, key)) &&
  Object.values(value).every(field => typeof field === "string");

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// Any card-only key, or a number field holding a card number (a phone number stays readable).
const looksLikeCard = (value: unknown) =>
  object(value) &&
  (["cvc", "expiryMonth", "expiryYear", "cardholder"].some(key => Object.hasOwn(value, key)) ||
    (typeof value.number === "string" && /^\d{13,19}$/.test(value.number.replace(/[\s-]/g, ""))));
const parsedObject = (value: string): unknown => {
  if (!value.trimStart().startsWith("{")) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};

export function buildVaultSetRequest(input: {
  ownerId: string;
  path: string;
  kind?: unknown;
  value: unknown;
  merge?: unknown;
  replace?: unknown;
}) {
  const kind = input.kind ?? "secret";
  if (kind !== "secret" && kind !== "login" && kind !== "card")
    throw new Error("ActAs vault kind must be secret, login or card.");
  // A card is written once: ActAs refuses a second write to an existing card.
  if (kind === "card" && input.replace !== undefined)
    throw new Error("ActAs vault card writes never replace an existing card.");
  if (kind === "card" && !cardShape(input.value))
    throw new Error("ActAs vault card writes require cardholder, number, expiryMonth, expiryYear, label and optional cvc, all strings, and no other fields.");
  if (input.merge !== undefined && (input.merge !== true || kind !== "login"))
    throw new Error("ActAs vault merge is supported only for login items.");
  if (kind === "secret" && (typeof input.value !== "string" || Buffer.byteLength(input.value, "utf8") > 1024 * 1024))
    throw new Error("ActAs vault secret writes require a string smaller than 1 MB.");
  if (kind === "login" && (!object(input.value) || Buffer.byteLength(JSON.stringify(input.value), "utf8") > 1024 * 1024))
    throw new Error("ActAs vault login writes require an object smaller than 1 MB.");

  return {
    ownerId: input.ownerId,
    productId: null,
    path: input.path,
    kind,
    value: input.value as string | LoginValue | CardValue,
    ...(kind === "secret" ? { replace: true } : {}),
    ...(input.merge === true ? { merge: true } : {}),
  };
}

export function buildVaultDeleteRequest(input: { ownerId: string; path: string }) {
  return {
    ownerId: input.ownerId,
    productId: null,
    path: input.path,
  };
}

export function buildVaultReadRequest(input: {
  ownerId: string;
  path: string;
  action?: unknown;
  field?: unknown;
}) {
  const action = input.action ?? "reveal";
  if (action !== "reveal" && action !== "totp:code")
    throw new Error("ActAs vault read action must be reveal or totp:code.");
  const normalizedAction = action as "reveal" | "totp:code";
  if (input.field !== undefined && (action !== "reveal" || typeof input.field !== "string"))
    throw new Error("ActAs vault field is supported only for reveal.");
  return {
    ownerId: input.ownerId,
    productId: null,
    path: input.path,
    action: normalizedAction,
    ...(typeof input.field === "string" ? { field: input.field } : {}),
  };
}

export function vaultReadResult(data: unknown, action: "reveal" | "totp:code", field?: string) {
  if (!object(data)) throw new Error("ActAs returned an invalid vault value.");
  if (action === "totp:code") {
    if (typeof data.code !== "string" || !/^\d{6}$/.test(data.code) ||
        typeof data.secondsRemaining !== "number" || !Number.isInteger(data.secondsRemaining) ||
        data.secondsRemaining < 1 || data.secondsRemaining > 30)
      throw new Error("ActAs returned an invalid authenticator code.");
    return { code: data.code, secondsRemaining: data.secondsRemaining };
  }
  if (typeof data.value !== "string") throw new Error("ActAs returned an invalid vault value.");
  if (field !== undefined) {
    if (data.field !== field) throw new Error("ActAs returned an invalid vault field.");
    return { value: data.value, field };
  }
  if (data.item !== undefined && !object(data.item)) throw new Error("ActAs returned an invalid login item.");
  // Card fields leave only through the fill: a read that looks like a card is refused, whatever ActAs sent.
  if (looksLikeCard(data.item) || looksLikeCard(parsedObject(data.value)))
    throw new Error("ActAs vault card items are read only by browser_secret_fill.");
  return { value: data.value, ...(data.item === undefined ? {} : { item: data.item }) };
}

/** The card item fields a fill may ask ActAs for, one at a time. */
export const CARD_FILL_FIELDS: ReadonlySet<string> = new Set([
  "number",
  "expiryMonth",
  "expiryYear",
  "cvc",
  "cardholder",
]);

/** One card field from ActAs, for the server's fill only; never the whole card. */
export function cardFieldResult(data: unknown, field: string) {
  if (
    !object(data) ||
    data.field !== field ||
    typeof data.value !== "string" ||
    data.value.length < 1 ||
    Object.keys(data).some((key) => key !== "value" && key !== "field")
  )
    throw new Error("ActAs returned an invalid card field.");
  return { value: data.value, field };
}

/** The session and login share their folder and exact optional suffix; a next segment is reserved for staged passwords. */
export function sessionLoginPath(path: string): string | undefined {
  const match = /^(\/.+)\/session(-[A-Za-z0-9-]+)?$/.exec(path);
  return match && !/(?:^|-)next(?:-|$)/.test(match[2] ?? "") ? `${match[1]}/login${match[2] ?? ""}` : undefined;
}

export function isLoginPath(path: string): boolean {
  const match = /^(\/.+)\/login(-[A-Za-z0-9-]+)?$/.exec(path);
  return !!match && !/(?:^|-)next(?:-|$)/.test(match[2] ?? "");
}

/** A saved browser session sits beside its corresponding login. */
export function buildVaultSessionPutRequest(input: {
  ownerId: string;
  path: string;
  expectedRevision: unknown;
  value: unknown;
}) {
  const loginPath = sessionLoginPath(input.path);
  if (!loginPath)
    throw new Error("ActAs vault session paths end in /session or /session-<suffix>.");
  if (typeof input.expectedRevision !== "number" || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)
    throw new Error("ActAs vault session writes need a whole expectedRevision, 0 for the first save.");
  const value = input.value;
  if (!object(value) || value.version !== 1 || value.loginPath !== loginPath ||
      !object(value.storageState) || Buffer.byteLength(JSON.stringify(value), "utf8") > 1024 * 1024)
    throw new Error("ActAs vault session writes need a version 1 session for the sibling login, smaller than 1 MB.");
  return {
    ownerId: input.ownerId,
    productId: null,
    path: input.path,
    value,
    expectedRevision: input.expectedRevision,
  };
}

export function vaultSessionResult(data: unknown) {
  if (!object(data) || !object(data.value) || typeof data.revision !== "number" || !Number.isSafeInteger(data.revision))
    throw new Error("ActAs returned an invalid vault session.");
  return { value: data.value, revision: data.revision };
}
