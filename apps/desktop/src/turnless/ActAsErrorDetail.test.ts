import { assert, describe, it } from "@effect/vitest";
import { actasRefusalMessage } from "./ActAsErrorDetail.ts";

describe("ActAs refusal detail", () => {
  it("passes the server code and message through", () => {
    const body = JSON.stringify({ error: { code: "use_login_item", message: "Store sign-in fields in one login item at /<product>/<service>/login." } });
    assert.equal(actasRefusalMessage(422, body),
      "ActAs refused the request (HTTP 422): use_login_item: Store sign-in fields in one login item at /<product>/<service>/login.");
  });

  it("falls back to the bare status for empty or non-JSON bodies", () => {
    assert.equal(actasRefusalMessage(500, "<html>oops</html>"), "ActAs refused the request (HTTP 500).");
    assert.equal(actasRefusalMessage(404, "{}"), "ActAs refused the request (HTTP 404).");
  });

  it("drops a message that echoes a sent value and caps length", () => {
    const echoed = JSON.stringify({ error: { code: "bad_value", message: "value hunter2-secret is invalid" } });
    assert.equal(actasRefusalMessage(400, echoed, ["hunter2-secret"]), "ActAs refused the request (HTTP 400): bad_value");
    const long = actasRefusalMessage(400, JSON.stringify({ error: "x".repeat(1000) }));
    assert.equal(long.length, 300);
  });
});
