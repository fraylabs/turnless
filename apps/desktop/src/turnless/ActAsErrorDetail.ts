const MAX_DETAIL = 300;

// ActAs answers errors as { error: { code, message } } (or { error: "text" }); return a short, plain refusal
// a seat can act on. Text containing any value the seat sent is dropped so secrets never echo back.
export function actasRefusalMessage(status: number, bodyText: string, sentValues: ReadonlyArray<string> = []): string {
  const base = "ActAs refused the request (HTTP " + status + ")";
  let body: unknown;
  try { body = JSON.parse(bodyText); } catch { return base + "."; }
  const error = body !== null && typeof body === "object" ? (body as Record<string, unknown>).error : undefined;
  const fields = error !== null && typeof error === "object" ? error as Record<string, unknown> : { message: error };
  const code = typeof fields.code === "string" && /^[a-z0-9_.-]{1,64}$/i.test(fields.code) ? fields.code : undefined;
  let message = typeof fields.message === "string"
    ? fields.message.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim() : "";
  if (message && sentValues.some(value => value.length >= 4 && message.includes(value))) message = "";
  const detail = [code, message].filter(Boolean).join(": ");
  if (!detail) return base + ".";
  const full = base + ": " + detail;
  return full.length > MAX_DETAIL ? full.slice(0, MAX_DETAIL - 1) + "…" : full;
}
