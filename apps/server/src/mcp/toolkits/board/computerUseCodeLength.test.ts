// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalConsole:off - test-only host capability fakes.
// Issue #49: a mailed code that is not exactly 6 digits, and misses that name their cause.
import { describe, expect, it } from "vite-plus/test";
import type { ThreadId } from "@t3tools/contracts";
import { createComputerUseActAsSecretProvider, resetComputerUseActAsProviderForTests } from "./computerUseActAsSecretProvider.ts";
import { codeHasAcceptedShape, codeLengthPattern, decodeComputerUsePurposeConfig, parseCodeLength, siteVerificationProblem } from "./computerUsePurposeConfig.ts";
import { ComputerUseSecretProviderFailure } from "./computerUse.ts";
import { runPrivateInputAttempt } from "./privateInputAttempt.ts";

// --- ActAs's own matching, copied unchanged (TypeScript types only) from ActAs
// repos/actas-release-091-20261119/server/ses-mail.ts: isSafeCodePattern (line 224) and subjectCode (line 237).
// The fake /code route below answers exactly as ActAs's Miss.check + findStoredCode do for a {code} subject.
function isSafeCodePattern(pattern: unknown): pattern is string {
  if (typeof pattern !== "string" || pattern.length > 90) return false;
  const numericRange = /^\\d\{([4-9]|1[0-2]),([4-9]|1[0-2])\}$/.exec(pattern);
  if (numericRange) return Number(numericRange[1]) <= Number(numericRange[2]);
  const atom = String.raw`(?:\\d|\[A-Z0-9\]|\[a-z0-9\]|\[A-Za-z0-9\])`;
  const m = new RegExp(`^${atom}\\{([1-9]|1[0-2])\\}(?:(?:\\[- \\]|\\[ -\\]|-| )\\??${atom}\\{([1-9]|1[0-2])\\})?$`).exec(pattern);
  if (!m) return false;
  const length = Number(m[1]) + Number(m[2] ?? 0);
  return length >= 4 && length <= 12;
}
function subjectCode(subject: string, wanted: string, codePattern?: string) {
  const parts = wanted.split("{code}");
  if (codePattern === undefined || parts.length !== 2 || !isSafeCodePattern(codePattern)) return undefined;
  const [head, tail] = parts as [string, string];
  if (subject.length < head.length + tail.length || !subject.startsWith(head) || !subject.endsWith(tail)) return undefined;
  const middle = subject.slice(head.length, subject.length - tail.length);
  return new RegExp(`^(?:${codePattern})$`).test(middle) ? middle.replace(/[ -]/, "") : undefined;
}
// ---

const threadId = "host-code-length-test" as ThreadId;
const jobId = "abcdefghijklmnopqrstuvwx12345678";
const identityId = "10000000-0000-4000-8000-000000000001";
const copyId = "10000000-0000-4000-8000-000000000002";
const clock = Date.parse("2026-10-12T13:00:00.000Z");
const envelope = (result: unknown) => new Response(JSON.stringify({ result }), { status: 200 });
const wantedSubject = "{code} is your GitHub Support verification code";
const baseSite = {
  accountRef: "synthetic-site-account",
  startUrl: "https://portal.example.invalid/sign-in",
  allowedOrigins: ["https://portal.example.invalid", "https://auth.example.invalid"],
  vaultPaths: { identifier: "/synthetic/site/identifier", password: "/synthetic/site/password" },
} as const;
const verification = (extra: Record<string, unknown> = {}, subject = wantedSubject) => ({ kind: "code" as const, connection: "synthetic-mail-codes",
  inboxId: "inbox_synthetic_04", sender: "noreply@example.invalid", subject, ...extra });

/** One consume against a fake ActAs whose inbox holds one mail with the given subject. */
async function consumeAgainstMail(mailSubject: string, extra: Record<string, unknown> = {}, subject = wantedSubject) {
  const patterns: string[] = [];
  const timeouts: unknown[] = [];
  const codeSite = { ...baseSite, verification: verification(extra, subject) };
  const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
    purposeConfig: { sites: { "synthetic-portal": codeSite as never } }, now: () => clock,
    fetch: async (input, init) => {
      const url = String(input), body = String(init?.body ?? "");
      if (url === "http://127.0.0.1/custody" && body.includes('"operation":"connect-host"'))
        return envelope({ token: "synthetic-copy-token-value", copyId, identityId, expiresAt: "2026-10-12T13:05:00.000Z" });
      if (url === "http://127.0.0.1/custody" && body.includes('"operation":"revoke-host-copy"')) return envelope({ revoked: true, provider401: true });
      if (url.endsWith("/code")) {
        const query = JSON.parse(body) as { subject: string; codePattern: unknown; timeoutMs: unknown };
        patterns.push(String(query.codePattern));
        timeouts.push(query.timeoutMs);
        if (!isSafeCodePattern(query.codePattern)) return new Response(JSON.stringify({ error: "invalid_code_request" }), { status: 400 });
        const code = mailSubject === query.subject ? undefined : subjectCode(mailSubject, query.subject, query.codePattern);
        return envelope(mailSubject === query.subject || code !== undefined
          ? { status: "matched", code: code ?? "000000", receivedAt: "2026-10-12T13:00:01.000Z" }
          : { status: "pending", reason: "subject_mismatch" });
      }
      throw new Error("unexpected synthetic route");
    } });
  const created = await provider.create({ threadId, jobId, machineId: "bx-test", accountRef: baseSite.accountRef, flow: "site-sign-in",
    siteId: "synthetic-portal", origin: "https://auth.example.invalid", kind: "code", ttlSeconds: 300, codeAfter: "2026-10-12T12:59:59.000Z" });
  try {
    const bytes = await provider.consume(created.providerHandle);
    const filled = Buffer.from(bytes).toString("utf8");
    bytes.fill(0);
    return { filled, patterns, timeouts, failure: undefined as ComputerUseSecretProviderFailure | undefined };
  } catch (cause) {
    return { filled: undefined, patterns, timeouts, failure: cause as ComputerUseSecretProviderFailure };
  } finally { await provider.revoke(created.providerHandle); resetComputerUseActAsProviderForTests(); }
}

describe("49 code length on the site-sign-in mailed-code path", () => {
  it("49-A an 8-digit code with the default length reads CODE_LENGTH_NOT_ACCEPTED carrying only the length", async () => {
    const run = await consumeAgainstMail("87654321 is your GitHub Support verification code");
    expect(run.filled).toBeUndefined();
    expect(run.failure).toMatchObject({ category: "mail_code_unavailable", providerErrorCode: "CODE_LENGTH_NOT_ACCEPTED", codeLength: 8 });
    // Default 6 first, then one wider ask for any 4-12 digits that waits for nothing.
    expect(run.patterns).toEqual(["\\d{6}", "\\d{4,12}"]);
    expect(run.timeouts[1]).toBe(0);
    // Neither the digits nor the subject ride on the failure.
    expect(JSON.stringify(run.failure) + String(run.failure?.message)).not.toMatch(/87654321|GitHub/);
  });

  it("49-B codeLength 8 asks for exactly eight digits and fills the code", async () => {
    const run = await consumeAgainstMail("87654321 is your GitHub Support verification code", { codeLength: 8 });
    expect(run.filled).toBe("87654321");
    expect(run.patterns).toEqual(["\\d{8}"]);
  });

  it("49-C a range codeLength sends \\d{a,b} and a code inside it fills; a one-length default stays \\d{6}", async () => {
    const ranged = await consumeAgainstMail("1234567 is your GitHub Support verification code", { codeLength: "6-8" });
    expect(ranged.filled).toBe("1234567");
    expect(ranged.patterns).toEqual(["\\d{6,8}"]);
    const plain = await consumeAgainstMail("123456 is your GitHub Support verification code");
    expect(plain.filled).toBe("123456");
    expect(plain.patterns).toEqual(["\\d{6}"]);
  });

  it("49-D a subject that really differs keeps CODE_SUBJECT_MISMATCH after the one wider ask", async () => {
    const run = await consumeAgainstMail("87654321 is your Other Service sign-in code");
    expect(run.failure).toMatchObject({ category: "mail_code_unavailable", providerErrorCode: "CODE_SUBJECT_MISMATCH", codeLength: undefined });
    expect(run.patterns).toEqual(["\\d{6}", "\\d{4,12}"]);
  });

  it("49-E a subject without a {code} placeholder is never asked twice", async () => {
    const run = await consumeAgainstMail("Some other subject", {}, "Synthetic sign-in code");
    expect(run.failure).toMatchObject({ providerErrorCode: "CODE_SUBJECT_MISMATCH" });
    expect(run.patterns).toEqual(["\\d{6}"]);
  });

  it("49-F a configured length too short for the mail's code is a length miss, a configured 4-12 range never asks twice", async () => {
    const short = await consumeAgainstMail("87654321 is your GitHub Support verification code", { codeLength: "4-7" });
    expect(short.failure).toMatchObject({ providerErrorCode: "CODE_LENGTH_NOT_ACCEPTED", codeLength: 8 });
    expect(short.patterns).toEqual(["\\d{4,7}", "\\d{4,12}"]);
    const wide = await consumeAgainstMail("Other 87654321", { codeLength: "4-12" });
    expect(wide.failure).toMatchObject({ providerErrorCode: "CODE_SUBJECT_MISMATCH" });
    expect(wide.patterns).toEqual(["\\d{4,12}"]);
  });

  it("49-G the seat-facing refusal for a length miss reaches the private-input attempt as a code and a count", async () => {
    const run = await consumeAgainstMail("87654321 is your GitHub Support verification code");
    const attempt = await runPrivateInputAttempt(async () => { throw run.failure; }, async () => {}, async () => true);
    expect(attempt).toMatchObject({ failed: true, providerCategory: "mail_code_unavailable", providerErrorCode: "CODE_LENGTH_NOT_ACCEPTED", providerCodeLength: 8 });
    expect(JSON.stringify(attempt)).not.toContain("87654321");
  });

  it("49-L an 8-digit '{code} is your GitHub Support verification code' mail: default, length 8, range", async () => {
    const mail = "87654321 is your GitHub Support verification code";
    const outcome = async (extra: Record<string, unknown>) => {
      const run = await consumeAgainstMail(mail, extra);
      return run.filled !== undefined ? "filled" : `${run.failure?.providerErrorCode}${run.failure?.codeLength !== undefined ? ` length ${run.failure.codeLength}` : ""}`;
    };
    const table = { default: await outcome({}), length8: await outcome({ codeLength: 8 }), range6to8: await outcome({ codeLength: "6-8" }) };
    console.log("49-OUTCOMES " + JSON.stringify(table));
    expect(table).toEqual({ default: "CODE_LENGTH_NOT_ACCEPTED length 8", length8: "filled", range6to8: "filled" });
  });

  it("49-H without a codeLength the pattern and the accepted shape stay 6 digits (apple-sign-in has no such field)", () => {
    expect(codeLengthPattern(undefined)).toBe("\\d{6}");
    expect(codeHasAcceptedShape("123456", undefined)).toBe(true);
    expect(codeHasAcceptedShape("12345678", undefined)).toBe(false);
  });

  it("49-I codeLength is one number or min-max of digits, 4 to 12, on a code verification only", () => {
    for (const ok of [4, 6, 8, 12, "8", "6-8", "4-12", "7-7"]) expect(parseCodeLength(ok), String(ok)).toBeDefined();
    for (const bad of [3, 13, 6.5, 0, -6, "3-8", "6-13", "8-6", "6-", "-8", "6,8", "six", "6-8-10", " 8", "\\d{6}", null, {}, [8], true])
      expect(parseCodeLength(bad), JSON.stringify(bad)).toBeUndefined();
    expect(codeLengthPattern(8)).toBe("\\d{8}");
    expect(codeLengthPattern("6-8")).toBe("\\d{6,8}");
    expect(codeLengthPattern("8-8")).toBe("\\d{8}");
    expect(isSafeCodePattern(codeLengthPattern("4-12"))).toBe(true);
    expect(isSafeCodePattern(codeLengthPattern(12))).toBe(true);
    const entry = (extra: Record<string, unknown>, kind = "code") => ({ ...baseSite, verification: { ...verification(extra), kind } });
    expect(decodeComputerUsePurposeConfig({ sites: { s: entry({ codeLength: 8 }) } })?.sites?.s?.verification).toMatchObject({ kind: "code", codeLength: 8 });
    expect(decodeComputerUsePurposeConfig({ sites: { s: entry({ codeLength: "6-8" }) } })?.sites?.s?.verification).toMatchObject({ codeLength: "6-8" });
    expect(decodeComputerUsePurposeConfig({ sites: { s: entry({}) } })?.sites?.s?.verification).not.toHaveProperty("codeLength");
    expect(decodeComputerUsePurposeConfig({ sites: { s: entry({ codeLength: 13 }) } })).toBeUndefined();
    expect(siteVerificationProblem(entry({ codeLength: 13 }))).toContain("verification.codeLength");
    expect(siteVerificationProblem(entry({ codeLength: "8-6" }))).toContain("verification.codeLength");
    expect(siteVerificationProblem(entry({ codeLength: 8 }))).toBeUndefined();
    expect(siteVerificationProblem(entry({ codeLength: 8 }, "link"))).toContain("verification.codeLength");
  });
});

describe("49 each miss has its own word", () => {
  const attempt = (status: number, error: string) => {
    const provider = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "host-only-test-capability",
      purposeConfig: { sites: { "synthetic-portal": { ...baseSite, verification: verification() } as never } }, now: () => clock,
      fetch: async () => new Response(JSON.stringify({ error }), { status }) });
    return provider.create({ threadId, jobId, machineId: "bx-test", accountRef: baseSite.accountRef, flow: "site-sign-in",
      siteId: "synthetic-portal", origin: "https://auth.example.invalid", kind: "code", ttlSeconds: 300, codeAfter: "2026-10-12T12:59:59.000Z" })
      .catch((cause: unknown) => cause as ComputerUseSecretProviderFailure);
  };
  it("49-J connection name, identity, management connection and any other ActAs refusal are told apart", async () => {
    expect(await attempt(400, "Unknown ActAs connection name.")).toMatchObject({ category: "connection_name_unknown" });
    expect(await attempt(400, "The named connection is revoked, missing or not an identity connection.")).toMatchObject({ category: "identity_missing" });
    expect(await attempt(400, "No readable management connection is loaded. A company administrator must import it.")).toMatchObject({ category: "management_connection_missing" });
    expect(await attempt(403, "ActAs custody access refused.")).toMatchObject({ category: "management_connection_missing" });
    expect(await attempt(400, "The ActAs connection request is invalid.")).toMatchObject({ category: "actas_rejected" });
    expect(await attempt(400, "ActAs refused it (HTTP 422, invalid).")).toMatchObject({ category: "actas_rejected" });
  });
});
