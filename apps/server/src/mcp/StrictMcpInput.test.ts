import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { strictMcpInputHandler } from "./StrictMcpInput.ts";

it.effect("rejects unknown MCP tool fields before invoking the handler", () =>
  Effect.gen(function* () {
  let invoked = false;
  const handle = strictMcpInputHandler(
    {
      type: "object",
      properties: { allowed: { type: "string" } },
    },
    (payload) => Effect.sync(() => {
      invoked = true;
      return payload;
    }),
  );

  const result = yield* Effect.exit(handle({ allowed: "yes", unexpected: true }));
  expect(Exit.isFailure(result)).toBe(true);
  expect(invoked).toBe(false);

  const accepted = yield* handle({ allowed: "yes" });
  expect(accepted).toEqual({ allowed: "yes" });
  expect(invoked).toBe(true);
  }),
);

it.effect("checks nested objects and leaves declared map values open", () =>
  Effect.gen(function* () {
  const schema = {
    type: "object",
    properties: {
      nested: { type: "object", properties: { value: { type: "string" } } },
      labels: { type: "object", additionalProperties: { type: "string" } },
    },
  };
  const closedObject = strictMcpInputHandler(schema, () => Effect.succeed({ ok: true }));
  expect(Exit.isFailure(yield* Effect.exit(closedObject({ nested: { surprise: 1 } })))).toBe(true);
  expect(yield* closedObject({ labels: { anyLabel: "ok" } })).toEqual({ ok: true });
  }),
);

it.effect("names every missing required field in one error before invoking the handler", () =>
  Effect.gen(function* () {
    let invoked = false;
    const handle = strictMcpInputHandler(
      {
        type: "object",
        properties: { a: { type: "string" }, b: { type: "string" }, c: { type: "string" } },
        required: ["a", "b", "c"],
      },
      () =>
        Effect.sync(() => {
          invoked = true;
          return { ok: true };
        }),
    );
    const error = yield* Effect.flip(handle({ b: "x" }));
    expect(invoked).toBe(false);
    expect(error.message).toBe("Missing input fields: $.a, $.c");
    expect((yield* Effect.flip(handle({ a: "x", b: "x" }))).message).toBe(
      "Missing input field: $.c",
    );
  }),
);
