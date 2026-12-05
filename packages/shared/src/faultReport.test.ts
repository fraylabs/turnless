// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { describe, expect, it } from "vite-plus/test";

import {
  buildFaultEvent,
  createFaultReporter,
  MAX_FAULTS_PER_RUN,
  parseFaultDsn,
  parseFaultStack,
  reportUncaughtFaults,
  scrubFaultText,
  type FaultRequest,
} from "./faultReport.ts";

const context = { app: "phone", release: "1.1.0 (25)", platform: "ios", osVersion: "26.1" };
const dsn = "https://0123456789abcdef0123456789abcdef@faults.example.test/7";

function recorder() {
  const calls: Array<{ url: string; init: FaultRequest }> = [];
  const report = createFaultReporter({
    dsn,
    context,
    fetch: (url, init) => {
      calls.push({ url, init });
      return Promise.resolve(undefined);
    },
    randomHex: () => "00112233445566778899aabbccddeeff",
    now: () => 1_800_000_000_000,
  });
  return { calls, report };
}

describe("parseFaultDsn", () => {
  it("turns a DSN into the project's store endpoint", () => {
    expect(parseFaultDsn(dsn)).toEqual({
      storeUrl:
        "https://faults.example.test/api/7/store/?sentry_key=0123456789abcdef0123456789abcdef",
      publicKey: "0123456789abcdef0123456789abcdef",
    });
  });

  it("gives no target for a missing, plain-HTTP, keyless or project-less value", () => {
    expect(parseFaultDsn(undefined)).toBeNull();
    expect(parseFaultDsn("  ")).toBeNull();
    expect(parseFaultDsn("not a url")).toBeNull();
    expect(parseFaultDsn("http://key@faults.example.test/7")).toBeNull();
    expect(parseFaultDsn("https://faults.example.test/7")).toBeNull();
    expect(parseFaultDsn("https://key:secret@faults.example.test/7")).toBeNull();
    expect(parseFaultDsn("https://key@faults.example.test/project")).toBeNull();
  });
});

describe("scrubFaultText", () => {
  it("masks addresses, tokens, hosts, query strings, IPs, home folders and long strings", () => {
    const scrubbed = scrubFaultText(
      [
        "scout@example.com could not reach https://mac-1234-m.turnless.sh/api/pair?code=abc123#top",
        "peer scouts-mac.tail1234.ts.net at 100.64.0.7",
        "bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.c2lnbmF0dXJlLXZhbHVl",
        "key 9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c",
        "file /Users/scout/Library/thing.json",
      ].join(" | "),
      1000,
    );
    expect(scrubbed).toBe(
      [
        "[address] could not reach https://[host]/api/pair",
        "peer [host] at [ip]",
        "bearer [token]",
        "key [long]",
        "file /Users/[user]/Library/thing.json",
      ].join(" | "),
    );
  });

  it("keeps an ordinary message whole and cuts a long one", () => {
    expect(scrubFaultText("crypto.getRandomValues must be defined")).toBe(
      "crypto.getRandomValues must be defined",
    );
    expect(scrubFaultText("word ".repeat(200))).toHaveLength(400);
    expect(scrubFaultText("at node_modules/react-native/Libraries/Core/setUp.js")).toBe(
      "at node_modules/react-native/Libraries/Core/setUp.js",
    );
  });
});

describe("parseFaultStack", () => {
  it("reads V8 and Hermes frames, oldest call first", () => {
    const frames = parseFaultStack(
      [
        "Error: boom",
        "    at makeKey (/Users/scout/app/src/phoneKeys.ts:12:9)",
        "    at anonymous (address at index.ios.bundle:1:234567)",
        "    at /Users/scout/app/src/start.ts:3:1",
      ].join("\n"),
    );
    expect(frames).toEqual([
      { function: "?", filename: "/Users/[user]/app/src/start.ts", lineno: 3, colno: 1 },
      { function: "anonymous", filename: "index.ios.bundle", lineno: 1, colno: 234567 },
      { function: "makeKey", filename: "/Users/[user]/app/src/phoneKeys.ts", lineno: 12, colno: 9 },
    ]);
  });

  it("gives no frames for a missing stack", () => {
    expect(parseFaultStack(undefined)).toEqual([]);
  });
});

describe("buildFaultEvent", () => {
  it("carries the error, the step, the app and the build, and nothing else", () => {
    const error = new TypeError("could not sign scout@example.com in");
    error.stack = "TypeError: x\n    at signIn (app.js:7:3)";
    expect(
      buildFaultEvent(error, "google sign-in", context, 1_800_000_000_000, "ab".repeat(16)),
    ).toEqual({
      event_id: "ab".repeat(16),
      timestamp: 1_800_000_000,
      platform: "javascript",
      level: "error",
      release: "phone@1.1.0 (25)",
      tags: { app: "phone", where: "google sign-in", os: "ios", os_version: "26.1" },
      exception: {
        values: [
          {
            type: "TypeError",
            value: "could not sign [address] in",
            stacktrace: {
              frames: [{ function: "signIn", filename: "app.js", lineno: 7, colno: 3 }],
            },
          },
        ],
      },
    });
  });

  it("describes a thrown value that is not an Error without printing it", () => {
    const event = buildFaultEvent({ secret: "value" }, "start", context, 0, "00".repeat(16));
    expect(event.exception).toEqual({
      values: [{ type: "object", value: "A value that is not an Error was thrown." }],
    });
  });
});

describe("createFaultReporter", () => {
  it("posts one scrubbed event to the project's store endpoint", () => {
    const { calls, report } = recorder();
    report(new Error("no route to scout@example.com"), "pairing");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://faults.example.test/api/7/store/?sentry_key=0123456789abcdef0123456789abcdef",
    );
    expect(calls[0]?.init.method).toBe("POST");
    const body = JSON.parse(calls[0]?.init.body ?? "{}");
    expect(body.exception.values[0].value).toBe("no route to [address]");
    expect(body.tags.where).toBe("pairing");
    expect(calls[0]?.init.body).not.toContain("scout@example.com");
  });

  it("does nothing without a DSN", () => {
    let called = false;
    const report = createFaultReporter({
      dsn: null,
      context,
      fetch: () => {
        called = true;
        return Promise.resolve(undefined);
      },
      randomHex: () => "00".repeat(16),
      now: () => 0,
    });
    report(new Error("boom"), "start");
    expect(called).toBe(false);
  });

  it("never throws, whether sending fails now or later", async () => {
    const rejecting = createFaultReporter({
      dsn,
      context,
      fetch: () => Promise.reject(new Error("offline")),
      randomHex: () => "00".repeat(16),
      now: () => 0,
    });
    const throwing = createFaultReporter({
      dsn,
      context,
      fetch: () => Promise.resolve(undefined),
      randomHex: () => {
        throw new Error("no random source");
      },
      now: () => 0,
    });
    expect(() => rejecting(new Error("boom"), "start")).not.toThrow();
    expect(() => throwing(new Error("boom"), "start")).not.toThrow();
    await Promise.resolve();
  });

  it("stops after the per-run floor so one repeating fault cannot flood", () => {
    const { calls, report } = recorder();
    for (let index = 0; index < MAX_FAULTS_PER_RUN + 5; index += 1) {
      report(new Error("again"), "render");
    }
    expect(calls).toHaveLength(MAX_FAULTS_PER_RUN);
  });
});

describe("reportUncaughtFaults", () => {
  it("reports an uncaught error and still calls the handler that was there", () => {
    const seen: Array<[unknown, boolean | undefined]> = [];
    let handler: ((error: unknown, isFatal?: boolean) => void) | undefined = (error, isFatal) => {
      seen.push([error, isFatal]);
    };
    const reported: Array<[unknown, string]> = [];
    reportUncaughtFaults(
      {
        getGlobalHandler: () => handler,
        setGlobalHandler: (next) => {
          handler = next;
        },
      },
      (error, where) => reported.push([error, where]),
    );
    const error = new Error("boom");
    handler?.(error, true);
    handler?.(error, false);
    expect(reported).toEqual([
      [error, "uncaught, fatal"],
      [error, "uncaught"],
    ]);
    expect(seen).toEqual([
      [error, true],
      [error, false],
    ]);
  });

  it("does nothing where the runtime has no such hook", () => {
    expect(() => reportUncaughtFaults(undefined, () => undefined)).not.toThrow();
  });
});
