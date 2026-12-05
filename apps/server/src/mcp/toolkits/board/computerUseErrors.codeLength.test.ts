// #49: the computer_secret mailed-code length refusal must reach the seat through the allowlist.
import { describe, expect, it } from "vite-plus/test";
import { computerUseSafeGuardDetail } from "./computerUseErrors.ts";

const head = "Private input failed at provider_consume (mail_code_unavailable), ComputerUseSecretProviderFailure, CODE_LENGTH_NOT_ACCEPTED";
const tail = "; inbox query diagnostics unavailable; stop this machine without retrying.";
const clause = (n: number | string) => ` (the mailed code has ${n} digits; set the site's verification.codeLength)`;

describe("49 CODE_LENGTH_NOT_ACCEPTED on the computer_secret path", () => {
  it("passes with the digit count clause, as computerUse.ts builds it", () => {
    for (const n of [4, 6, 8, 9, 12]) {
      const m = `${head}${clause(n)}${tail}`;
      expect(computerUseSafeGuardDetail(m)).toBe(m);
    }
  });
  it("passes with the clause followed by the inbox summary", () => {
    const m = `${head}${clause(8)}; inbox scanned=3, fresh=1, sender=match, subject=match, freshness=match; stop this machine without retrying.`;
    expect(computerUseSafeGuardDetail(m)).toBe(m);
  });
  it("passes without the clause", () => {
    const m = `${head}${tail}`;
    expect(computerUseSafeGuardDetail(m)).toBe(m);
  });
  it("refuses a count outside 4..12 and any free text in the clause", () => {
    expect(computerUseSafeGuardDetail(`${head}${clause(3)}${tail}`)).toBeUndefined();
    expect(computerUseSafeGuardDetail(`${head}${clause(13)}${tail}`)).toBeUndefined();
    expect(computerUseSafeGuardDetail(`${head}${clause("12345678")}${tail}`)).toBeUndefined();
    expect(computerUseSafeGuardDetail(`${head} (the mailed code is 12345678)${tail}`)).toBeUndefined();
  });
});
