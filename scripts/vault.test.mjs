import { test } from "vite-plus/test";
import * as NodeAssert from "node:assert/strict";
import {
  canonicalPath,
  connection,
  deleteSecret,
  listPaths,
  moveItem,
  readSecret,
  revealLogin,
  totpCode,
  VaultError,
  writeCard,
  writeLogin,
  writeSecret,
} from "./vault.mjs";

const conn = { apiUrl: "http://127.0.0.1:43821/vault", token: "b".repeat(40), transport: "broker" };

test("canonical paths are project, environment, folder and key", () => {
  NodeAssert.equal(
    canonicalPath({
      project: "example-restricted",
      environment: "prod",
      folder: "/secrets",
      key: "A_KEY",
    }),
    "/example-restricted/prod/secrets/A_KEY",
  );
  NodeAssert.equal(
    canonicalPath({ project: "example-operations", environment: "prod", folder: "/", key: "K" }),
    "/example-operations/prod/K",
  );
  NodeAssert.throws(
    () => canonicalPath({ project: "..", environment: "prod", folder: "/a b", key: "K" }),
    VaultError,
  );
});

test("connection requires the seat-scoped broker and ignores legacy file configuration", async () => {
  const previous = {
    url: process.env.TURNLESS_ACTAS_VAULT_URL,
    token: process.env.TURNLESS_ACTAS_VAULT_TOKEN,
    legacy: process.env.ACTAS_VAULT_CONNECTION,
  };
  try {
    delete process.env.TURNLESS_ACTAS_VAULT_URL;
    delete process.env.TURNLESS_ACTAS_VAULT_TOKEN;
    process.env.ACTAS_VAULT_CONNECTION = "/a/legacy/management-file.json";
    await NodeAssert.rejects(
      connection(),
      (e) =>
        e instanceof VaultError &&
        e.message === "Turnless ActAs vault access is unavailable for this seat.",
    );
  } finally {
    if (previous.url === undefined) delete process.env.TURNLESS_ACTAS_VAULT_URL;
    else process.env.TURNLESS_ACTAS_VAULT_URL = previous.url;
    if (previous.token === undefined) delete process.env.TURNLESS_ACTAS_VAULT_TOKEN;
    else process.env.TURNLESS_ACTAS_VAULT_TOKEN = previous.token;
    if (previous.legacy === undefined) delete process.env.ACTAS_VAULT_CONNECTION;
    else process.env.ACTAS_VAULT_CONNECTION = previous.legacy;
  }
});

test("readSecret uses the local broker and returns its in-process value", async () => {
  let seen;
  const value = await readSecret("/p/prod/K", {
    conn,
    fetcher: async (url, init) => {
      seen = { url, init, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ result: { value: "synthetic-value" } }));
    },
  });
  NodeAssert.equal(value, "synthetic-value");
  NodeAssert.equal(seen.url, conn.apiUrl);
  NodeAssert.equal(seen.init.method, "POST");
  NodeAssert.equal(seen.init.headers.Authorization, "Bearer " + conn.token);
  NodeAssert.deepEqual(seen.body, { operation: "read", path: "/p/prod/K" });
});

test("listPaths and writeSecret use the broker operations", async () => {
  const requests = [];
  const fetcher = async (url, init) => {
    requests.push({ url, method: init.method, body: JSON.parse(init.body) });
    return new Response(
      JSON.stringify({
        result: requests.length === 1 ? { paths: ["/p/prod/K"] } : { saved: true },
      }),
    );
  };
  NodeAssert.deepEqual(await listPaths("/p/prod/", { conn, fetcher }), ["/p/prod/K"]);
  await writeSecret("/p/prod/K", "synthetic-value", { conn, fetcher });
  NodeAssert.deepEqual(
    requests.map((request) => request.body),
    [
      { operation: "list", prefix: "/p/prod/" },
      { operation: "write", path: "/p/prod/K", value: "synthetic-value" },
    ],
  );
});

test("deleteSecret sends the exact path and does not return a value", async () => {
  let request;
  const result = await deleteSecret("/example-source/probe/WRITE_TEST", {
    conn,
    fetcher: async (url, init) => {
      request = { url, method: init.method, body: JSON.parse(init.body) };
      return new Response(
        JSON.stringify({ result: { deleted: true, path: "/example-source/probe/WRITE_TEST" } }),
      );
    },
  });
  NodeAssert.equal(result, undefined);
  NodeAssert.deepEqual(request, {
    url: conn.apiUrl,
    method: "POST",
    body: { operation: "delete", path: "/example-source/probe/WRITE_TEST" },
  });
});

test("moveItem sends only the source and destination paths and returns no item contents", async () => {
  let request;
  const result = await moveItem(
    "/example-source/service/login",
    "/example-destination/service/login",
    {
      conn,
      fetcher: async (url, init) => {
        request = { url, method: init.method, body: JSON.parse(init.body) };
        return new Response(
          JSON.stringify({
            result: {
              moved: true,
              from: "/example-source/service/login",
              to: "/example-destination/service/login",
              value: "must-not-escape",
            },
          }),
        );
      },
    },
  );
  NodeAssert.equal(result, undefined);
  NodeAssert.deepEqual(request, {
    url: conn.apiUrl,
    method: "POST",
    body: {
      operation: "move",
      from: "/example-source/service/login",
      to: "/example-destination/service/login",
    },
  });
});

test("login writes preserve the item object and request merge only when explicitly asked", async () => {
  const requests = [];
  const fetcher = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ result: { saved: true } }));
  };
  const item = {
    title: "Synthetic Login",
    username: "synthetic-user",
    password: "synthetic-password",
  };
  await writeLogin("/example-destination/service/login", item, { conn, fetcher });
  await writeLogin(
    "/example-destination/service/login",
    { password: "rotated" },
    { merge: true, conn, fetcher },
  );
  NodeAssert.deepEqual(requests, [
    { operation: "write", path: "/example-destination/service/login", kind: "login", value: item },
    {
      operation: "write",
      path: "/example-destination/service/login",
      kind: "login",
      value: { password: "rotated" },
      merge: true,
    },
  ]);
});

test("card writes forward the card once, with no replace or merge", async () => {
  const requests = [];
  const fetcher = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ result: { saved: true } }));
  };
  const card = {
    cardholder: "Synthetic Holder",
    number: "synthetic-number",
    expiryMonth: "12",
    expiryYear: "2031",
    label: "Synthetic card",
  };
  await writeCard("/company/cards/synthetic", card, { conn, fetcher });
  NodeAssert.deepEqual(requests, [
    { operation: "write", path: "/company/cards/synthetic", kind: "card", value: card },
  ]);
  await NodeAssert.rejects(
    writeCard("/company/cards/synthetic", "synthetic-number", { conn, fetcher }),
    (e) => e instanceof VaultError && !e.message.includes("synthetic-number"),
  );
});

test("login reveal returns the structured item or a selected field", async () => {
  const requests = [];
  const fetcher = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    return new Response(
      JSON.stringify({
        result: body.field
          ? { value: "synthetic-user", field: body.field }
          : { value: '{"username":"synthetic-user"}', item: { username: "synthetic-user" } },
      }),
    );
  };
  NodeAssert.deepEqual(await revealLogin("/example-destination/service/login", { conn, fetcher }), {
    value: '{"username":"synthetic-user"}',
    item: { username: "synthetic-user" },
  });
  NodeAssert.deepEqual(
    await revealLogin("/example-destination/service/login", { field: "username", conn, fetcher }),
    {
      value: "synthetic-user",
      field: "username",
    },
  );
  NodeAssert.deepEqual(requests, [
    { operation: "read", path: "/example-destination/service/login", action: "reveal" },
    {
      operation: "read",
      path: "/example-destination/service/login",
      action: "reveal",
      field: "username",
    },
  ]);
});

test("TOTP requests pass the action and return only a validated current code", async () => {
  let request;
  const result = await totpCode("/example-destination/service/login", {
    conn,
    fetcher: async (_url, init) => {
      request = JSON.parse(init.body);
      return new Response(JSON.stringify({ result: { code: "123456", secondsRemaining: 15 } }));
    },
  });
  NodeAssert.deepEqual(request, {
    operation: "read",
    path: "/example-destination/service/login",
    action: "totp:code",
  });
  NodeAssert.deepEqual(result, { code: "123456", secondsRemaining: 15 });
});

test("broker failures never expose unreadable bodies or capability tokens", async () => {
  await NodeAssert.rejects(
    readSecret("/p/prod/K", {
      conn,
      fetcher: async () => new Response("synthetic-secret-body", { status: 403 }),
    }),
    (e) =>
      e instanceof VaultError &&
      !e.message.includes("synthetic-secret-body") &&
      !e.message.includes(conn.token),
  );
});
