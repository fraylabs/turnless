import { expect, it } from "@effect/vitest";
import { custodyBodyLimitBytes, custodyBodyTooLarge, readCustodyBody } from "./ActAsCustodyBody.ts";
import { isActAsAccessEnrollmentBody } from "./ActAsManagementRequest.ts";

const ownerId = "f000000a-0000-4000-9000-00000000000a";
const installationId = "a".repeat(64);

async function* chunked(text: string, size = 16 * 1024) {
  const bytes = Buffer.from(text);
  for (let offset = 0; offset < bytes.length; offset += size) yield bytes.subarray(offset, offset + size);
}

it("accepts a full ~64 KB 22-binding policy request so it reaches validation", async () => {
  const bindings = Array.from({ length: 22 }, (_, index) => ({
    schemaVersion: 1, ownerId, installationId, seatId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    identityId: `agt_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, rosterRevision: 1, rosterDigest: "b".repeat(64),
    access: Array.from({ length: 36 }, (_, scope) => ({ resource: `/products/synthetic-${index}/scope-${scope}`, read: true, write: false })),
  }));
  const policy = { schemaVersion: 1, expectedRevision: 4, policy: { schemaVersion: 1, ownerId, revision: 5, bindings } };
  const text = JSON.stringify({ operation: "management-call", resource: "agent-access", method: "PUT", action: "policy", body: policy });
  expect(Buffer.byteLength(text)).toBeGreaterThan(64_000);
  expect(Buffer.byteLength(text)).toBeLessThan(80_000);
  const read = await readCustodyBody(chunked(text));
  expect(read.ok).toBe(true);
  const parsed = JSON.parse(read.ok ? read.text : "{}") as { body: unknown };
  expect(isActAsAccessEnrollmentBody({ action: "policy", body: parsed.body })).toBe(true);
});

it("refuses a body over 1 MiB while streaming, with a fixed JSON reason", async () => {
  let yielded = 0;
  async function* oversized() {
    for (let index = 0; index < 200; index += 1) { yielded += 1; yield Buffer.alloc(16 * 1024, 0x61); }
  }
  expect(await readCustodyBody(oversized())).toEqual({ ok: false });
  expect(yielded).toBe(Math.floor(custodyBodyLimitBytes / (16 * 1024)) + 1);
  expect(await readCustodyBody(chunked("a".repeat(custodyBodyLimitBytes)))).toMatchObject({ ok: true });
  expect(custodyBodyLimitBytes).toBe(1024 * 1024);
  expect(JSON.parse(JSON.stringify(custodyBodyTooLarge)))
    .toEqual({ error: "ActAs custody request too large.", code: "custody_body_too_large", limitBytes: 1024 * 1024 });
});
