import { describe, expect, it } from "vite-plus/test";
import { buildVaultDeleteRequest, buildVaultReadRequest, buildVaultSessionPutRequest, buildVaultSetRequest, cardFieldResult, isLoginPath, vaultReadResult, vaultSessionResult } from "./ActAsVaultBroker.ts";

const ownerId = "synthetic-owner";
const path = "/acme/video/login";

describe("ActAs vault broker login forwarding", () => {
  it("builds a value-free delete request for the exact path", () => {
    expect(buildVaultDeleteRequest({ ownerId, path: "/acme-public/probe/WRITE_TEST" })).toEqual({
      ownerId, productId: null, path: "/acme-public/probe/WRITE_TEST",
    });
  });

  it("keeps string-secret writes compatible and forwards typed login writes", () => {
    expect(buildVaultSetRequest({ ownerId, path, value: "synthetic-secret" })).toEqual({
      ownerId, productId: null, path, kind: "secret", value: "synthetic-secret", replace: true,
    });
    const item = { username: "synthetic-user", password: "synthetic-password" };
    expect(buildVaultSetRequest({ ownerId, path, kind: "login", value: item })).toEqual({
      ownerId, productId: null, path, kind: "login", value: item,
    });
    expect(buildVaultSetRequest({ ownerId, path, kind: "login", value: { password: "rotated" }, merge: true })).toEqual({
      ownerId, productId: null, path, kind: "login", value: { password: "rotated" }, merge: true,
    });
  });

  it("rejects unsupported kinds, invalid login shapes and secret merges", () => {
    expect(() => buildVaultSetRequest({ ownerId, path, kind: "note", value: {} })).toThrow("kind must be secret, login or card");
    expect(() => buildVaultSetRequest({ ownerId, path, kind: "login", value: "not-an-object" })).toThrow("login writes require an object");
    expect(() => buildVaultSetRequest({ ownerId, path, kind: "secret", value: "secret", merge: true })).toThrow("merge is supported only for login");
  });

  it("forwards a card write once, with no replace, and keeps its values out of errors", () => {
    const cardPath = "/company/cards/synthetic";
    const card = { cardholder: "Synthetic Holder", number: "4000000000009999", expiryMonth: "12", expiryYear: "2031", label: "Synthetic card" };
    expect(buildVaultSetRequest({ ownerId, path: cardPath, kind: "card", value: card })).toEqual({
      ownerId, productId: null, path: cardPath, kind: "card", value: card,
    });
    expect(buildVaultSetRequest({ ownerId, path: cardPath, kind: "card", value: { ...card, cvc: "123" } }).value).toEqual({ ...card, cvc: "123" });
    const refusals = [
      () => buildVaultSetRequest({ ownerId, path: cardPath, kind: "card", value: { ...card, pin: "4321" } }),
      () => buildVaultSetRequest({ ownerId, path: cardPath, kind: "card", value: { ...card, expiryMonth: 12 } }),
      () => buildVaultSetRequest({ ownerId, path: cardPath, kind: "card", value: { ...card, label: undefined } }),
      () => buildVaultSetRequest({ ownerId, path: cardPath, kind: "card", value: "4000000000009999" }),
      () => buildVaultSetRequest({ ownerId, path: cardPath, kind: "card", value: card, replace: true }),
      () => buildVaultSetRequest({ ownerId, path: cardPath, kind: "card", value: card, merge: true }),
    ];
    for (const refusal of refusals) {
      let message = "";
      try { refusal(); } catch (error) { message = error instanceof Error ? error.message : String(error); }
      expect(message).toMatch(/^ActAs vault /);
      for (const value of ["Synthetic Holder", "4000000000009999", "2031", "4321", "Synthetic card"]) expect(message).not.toContain(value);
    }
  });

  it("forwards reveal fields and TOTP-code actions, returning only validated fields", () => {
    expect(buildVaultReadRequest({ ownerId, path })).toEqual({ ownerId, productId: null, path, action: "reveal" });
    expect(buildVaultReadRequest({ ownerId, path, action: "reveal", field: "username" })).toEqual({
      ownerId, productId: null, path, action: "reveal", field: "username",
    });
    expect(buildVaultReadRequest({ ownerId, path, action: "totp:code" })).toEqual({
      ownerId, productId: null, path, action: "totp:code",
    });
    expect(vaultReadResult({ value: '{"username":"synthetic-user"}', item: { username: "synthetic-user" } }, "reveal"))
      .toEqual({ value: '{"username":"synthetic-user"}', item: { username: "synthetic-user" } });
    expect(vaultReadResult({ value: "synthetic-user", field: "username" }, "reveal", "username"))
      .toEqual({ value: "synthetic-user", field: "username" });
    expect(vaultReadResult({ code: "123456", secondsRemaining: 15 }, "totp:code"))
      .toEqual({ code: "123456", secondsRemaining: 15 });
  });

  it("never passes a card on through a read, and takes one card field only for the fill", () => {
    const card = {
      cardholder: "Fake Holder",
      number: "4000000000000000",
      expiryMonth: "07",
      expiryYear: "2031",
      label: "fake",
    };
    expect(() => vaultReadResult({ value: JSON.stringify(card) }, "reveal")).toThrow(
      /read only by browser_secret_fill/,
    );
    expect(() => vaultReadResult({ value: "x", item: card }, "reveal")).toThrow(
      /read only by browser_secret_fill/,
    );
    for (const value of [
      JSON.stringify({ number: card.number, cardholder: card.cardholder }),
      JSON.stringify({ number: "4000 0000 0000 0000" }),
      `  ${JSON.stringify(card)}`,
      JSON.stringify({ cvc: "123" }),
    ])
      expect(() => vaultReadResult({ value }, "reveal")).toThrow(/read only by browser_secret_fill/);
    expect(() =>
      vaultReadResult({ value: "x", item: { number: card.number, cardholder: card.cardholder } }, "reveal"),
    ).toThrow(/read only by browser_secret_fill/);
    // A phone number is not a card.
    expect(vaultReadResult({ value: JSON.stringify({ number: "+15550000000" }) }, "reveal")).toEqual({
      value: JSON.stringify({ number: "+15550000000" }),
    });
    expect(cardFieldResult({ value: "4000000000000000", field: "number" }, "number")).toEqual({
      value: "4000000000000000",
      field: "number",
    });
    for (const reply of [
      { value: "4000", field: "cvc" },
      { value: "", field: "number" },
      { value: "4000", field: "number", card },
      { card },
      "4000",
    ])
      expect(() => cardFieldResult(reply, "number")).toThrow(
        "ActAs returned an invalid card field.",
      );
  });
});

describe("ActAs vault broker sessions", () => {
  const value = { version: 1, loginPath: "/co/site/login", storageState: { cookies: [], origins: [] }, userAgent: "UA", egressId: "turnless-browser" };

  it("forwards a session save for the sibling login with its revision", () => {
    expect(buildVaultSessionPutRequest({ ownerId: "owner", path: "/co/site/session", expectedRevision: 0, value })).toEqual({
      ownerId: "owner", productId: null, path: "/co/site/session", value, expectedRevision: 0,
    });
  });

  it("pairs session suffixes exactly and rejects unrelated vault paths", () => {
    const suffixed = { ...value, loginPath: "/co/site/login-b-12" };
    expect(buildVaultSessionPutRequest({ ownerId: "o", path: "/co/site/session-b-12", expectedRevision: 0, value: suffixed })).toMatchObject({ path: "/co/site/session-b-12", value: suffixed });
    for (const path of ["/co/site/session-", "/co/site/session-b_1", "/co/site/session-next", "/co/site/session-next-20261102-abcdef", "/co/site/session-b-next", "/co/site/session-b-next-20261102-abcdef", "/co/site/card", "/co/site/code", "/co/site/new-password-b", "/co/site/login-b"])
      expect(() => buildVaultSessionPutRequest({ ownerId: "o", path, expectedRevision: 0, value: suffixed })).toThrow();
    for (const loginPath of ["/co/site/login", "/co/site/login-b", "/co/other/login-b-12", "/co/site/new-password-b-12"])
      expect(() => buildVaultSessionPutRequest({ ownerId: "o", path: "/co/site/session-b-12", expectedRevision: 0, value: { ...suffixed, loginPath } })).toThrow();
  });

  it("recognizes only plain or valid suffixed sibling login paths", () => {
    for (const path of ["/co/site/login", "/co/site/login-b-12"]) expect(isLoginPath(path)).toBe(true);
    for (const path of ["/co/site/login-", "/co/site/login-b_12", "/co/site/login-b.c", "/co/site/loginb", "/co/site/login-next", "/co/site/login-next-20261102-abcdef", "/co/site/login-b-next", "/co/site/login-b-next-20261102-abcdef", "/co/site/new-password-b"]) expect(isLoginPath(path)).toBe(false);
  });

  it("refuses other paths, revisions and session shapes before ActAs", () => {
    expect(() => buildVaultSessionPutRequest({ ownerId: "o", path: "/co/site/login", expectedRevision: 0, value })).toThrow();
    for (const expectedRevision of [-1, 1.5, "0", undefined])
      expect(() => buildVaultSessionPutRequest({ ownerId: "o", path: "/co/site/session", expectedRevision, value })).toThrow();
    for (const bad of [{ ...value, version: 2 }, { ...value, loginPath: "/co/other/login" }, { ...value, storageState: [] },
      { ...value, userAgent: "x".repeat(1024 * 1024) }])
      expect(() => buildVaultSessionPutRequest({ ownerId: "o", path: "/co/site/session", expectedRevision: 0, value: bad })).toThrow();
  });

  it("returns the saved session and its revision only", () => {
    expect(vaultSessionResult({ value, revision: 4, savedAt: "x" })).toEqual({ value, revision: 4 });
    expect(() => vaultSessionResult({ value: "x", revision: 4 })).toThrow();
    expect(() => vaultSessionResult({ value, revision: "4" })).toThrow();
  });
});
