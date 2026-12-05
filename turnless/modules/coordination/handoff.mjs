// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
const fields = new Set([
  "actasHandoffId",
  "service",
  "url",
  "account",
  "passwordPath",
  "passwordDeliveryKey",
  "steps",
  "humanStep",
  "codeInbox",
  "prefill",
]);
const steps = new Set(["sign_up", "phone_check", "captcha", "id_check", "other"]);
const secretKey =
  /password|passwd|secret|token|api.?key|authorization|credential|private.?key|otp|verification.?code|security.?code|cvv|credit.?card|ssn|(^|[_-])pin($|[_-])/i;
const secretValue =
  /-----BEGIN .*PRIVATE KEY|Bearer\s+\S+|(?:sk|ghp|gho|github_pat|AKIA|ASIA)[_-]?[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|^[A-Fa-f0-9]{32,}$|^[A-Za-z0-9+/=_-]{32,}$/;
function object(value, allowed, name) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.has(key))
  )
    throw Error(`${name} has unsupported fields`);
}
function text(value, name, max = 200) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    /[\r\n\u0000]/.test(value)
  )
    throw Error(`${name} must be one line of at most ${max} characters`);
  return value.trim();
}
/** Validate before storage. Turnless treats ActAs identifiers and vault paths as opaque text. */
export function normalizeHandoff(value) {
  object(value, fields, "handoff");
  const out = {
    service: text(value.service, "service"),
    url: text(value.url, "url", 2000),
    account: text(value.account, "account"),
    steps: [],
    humanStep: value.humanStep,
  };
  let url;
  try {
    url = new URL(out.url);
  } catch {
    throw Error("handoff url must be https");
  }
  if (url.protocol !== "https:" || url.username || url.password)
    throw Error("handoff url must be https without embedded credentials");
  if (!steps.has(out.humanStep)) throw Error("Unsupported handoff humanStep");
  if (!Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > 3)
    throw Error("handoff steps must contain 1–3 lines");
  out.steps = value.steps.map((step) => text(step, "step"));
  if (value.actasHandoffId !== undefined)
    out.actasHandoffId = text(value.actasHandoffId, "actasHandoffId");
  if (value.passwordPath !== undefined) {
    out.passwordPath = text(value.passwordPath, "passwordPath", 500);
    if (
      !/^\/[A-Za-z0-9_./-]+$/.test(out.passwordPath) ||
      out.passwordPath.split("/").some((part) => part === ".." || part === ".")
    )
      throw Error("passwordPath must be a vault path, never a password value");
  }
  if (value.passwordDeliveryKey !== undefined) {
    const key = text(value.passwordDeliveryKey, "passwordDeliveryKey", 80);
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(key))
      throw Error("passwordDeliveryKey must be the key used to deliver the password.");
    out.passwordDeliveryKey = key;
  }
  if (value.codeInbox !== undefined) {
    object(value.codeInbox, new Set(["address", "id"]), "codeInbox");
    out.codeInbox = {
      address: text(value.codeInbox.address, "codeInbox address"),
      id: text(value.codeInbox.id, "codeInbox id"),
    };
  }
  if (value.prefill !== undefined) {
    if (
      !value.prefill ||
      typeof value.prefill !== "object" ||
      Array.isArray(value.prefill) ||
      Object.keys(value.prefill).length > 20
    )
      throw Error("prefill must be a non-secret field/value map (at most 20 fields)");
    out.prefill = Object.fromEntries(
      Object.entries(value.prefill).map(([key, value]) => {
        const field = text(key, "prefill field", 80),
          content = text(value, "prefill value", 500);
        if (
          ["__proto__", "constructor", "prototype"].includes(field) ||
          secretKey.test(field) ||
          secretValue.test(content)
        )
          throw Error("prefill must not contain passwords, tokens, codes or other secrets");
        return [field, content];
      }),
    );
  }
  return out;
}
