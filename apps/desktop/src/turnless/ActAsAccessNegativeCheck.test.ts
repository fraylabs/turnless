import { assert, describe, it } from "@effect/vitest";
import { checkActAsRejectsSyntheticSeat } from "./ActAsAccessNegativeCheck.ts";

describe("ActAs synthetic negative check", () => {
  it("makes one bounded read with a fake bearer and accepts only 401", async () => {
    let calls = 0;
    const result = await checkActAsRejectsSyntheticSeat("https://actas.dev", "a".repeat(64), ["00000000-0000-4000-8000-000000000000"], async (input, init) => {
      calls++;
      assert.equal(String(input), "https://actas.dev/api/v1/agent-access/self");
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      assert.equal(init?.signal instanceof AbortSignal, true);
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("Authorization"), "Bearer turnless-synthetic-invalid-credential");
      assert.match(headers.get("X-Turnless-Seat-Id") ?? "", /^[0-9a-f-]{36}$/);
      assert.notEqual(headers.get("X-Turnless-Seat-Id"), "00000000-0000-4000-8000-000000000000");
      assert.equal(headers.get("X-Turnless-Installation-Id"), "a".repeat(64));
      assert.equal(init?.body, undefined);
      return new Response(null, { status: 401 });
    });
    assert.equal(calls, 1);
    assert.deepEqual(result, { performed: true, passed: true, status: 401, reason: "synthetic-seat-rejected" });
  });

  it("does not call the endpoint for malformed origins and fails on any other status", async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return new Response(null, { status: 200 }); };
    assert.equal((await checkActAsRejectsSyntheticSeat("http://actas.dev", "b".repeat(64), [], fetchImpl)).reason,
      "invalid-configured-api");
    assert.equal((await checkActAsRejectsSyntheticSeat("https://actas.dev", "bad", [], fetchImpl)).reason,
      "invalid-installation-id");
    assert.equal((await checkActAsRejectsSyntheticSeat("https://actas.dev", "b".repeat(64), [], fetchImpl)).passed, false);
    assert.equal(calls, 1);
  });
});
