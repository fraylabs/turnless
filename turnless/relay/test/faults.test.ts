// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { describe, expect, it } from "vite-plus/test";

import { MAX_FAULTS_PER_RUN } from "../../../packages/shared/src/faultReport.ts";
import { relayFaults } from "../src/faults.ts";

const DSN = "https://0123456789abcdef0123456789abcdef@faults.example.test/7";

function collector() {
  const sent: { url: string; body: string }[] = [];
  const send = (async (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(url), body: String(init?.body) });
    return new Response("{}");
  }) as typeof fetch;
  return { sent, report: relayFaults(send) };
}

describe("relay fault reports", () => {
  it("reports a failure on the relay's own route, masked, and hands it to the Worker", () => {
    const { sent, report } = collector();
    const waited: Promise<unknown>[] = [];
    report(
      DSN,
      { waitUntil: (promise) => void waited.push(promise) },
      new Error("D1_ERROR for scout@example.com at https://db.example.test/q?token=abc"),
      new Request("https://relay.example.test/v1/push", { method: "POST" }),
    );
    expect(sent).toHaveLength(1);
    expect(waited).toHaveLength(1);
    expect(sent[0]!.url).toBe(
      "https://faults.example.test/api/7/store/?sentry_key=0123456789abcdef0123456789abcdef",
    );
    const event = JSON.parse(sent[0]!.body);
    expect(event.release).toBe("relay@unversioned");
    expect(event.tags.where).toBe("POST /v1/push");
    expect(sent[0]!.body).not.toMatch(/scout@example\.com|db\.example\.test|token=abc/);
  });

  it("never names the path or host of phone traffic passing through", () => {
    const { sent, report } = collector();
    report(
      DSN,
      undefined,
      new Error("upstream closed"),
      new Request("https://quiet-otter-m.example.test/api/threads/thread-123/messages"),
    );
    expect(JSON.parse(sent[0]!.body).tags.where).toBe("GET (forwarded)");
    expect(sent[0]!.body).not.toMatch(/quiet-otter|thread-123/);
  });

  it("sends nothing without a collector, and stops when a fault repeats", () => {
    const off = collector();
    off.report(
      undefined,
      undefined,
      new Error("x"),
      new Request("https://relay.example.test/v1/push"),
    );
    expect(off.sent).toHaveLength(0);

    const on = collector();
    for (let i = 0; i < MAX_FAULTS_PER_RUN + 5; i += 1)
      on.report(DSN, undefined, new Error("x"), new Request("https://relay.example.test/v1/push"));
    expect(on.sent).toHaveLength(MAX_FAULTS_PER_RUN);
  });
});
