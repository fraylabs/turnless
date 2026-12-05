import {
  ADD_SECRET_NO_PATH,
  ADD_SECRET_UNREACHABLE,
  addSecretAfterSave,
} from "@t3tools/client-runtime/state/turnless-mobile";
import { describe, expect, it } from "vite-plus/test";

const fields = { value: "synthetic-value", note: "Synthetic note" };

describe("Add secret on the phone", () => {
  it("shows a refusal with its reason as not saved and keeps the value and note", () => {
    const after = addSecretAfterSave(fields, {
      path: null,
      reason: "ActAs refused it (HTTP 403, forbidden).",
    });
    expect(after).toEqual({
      ...fields,
      outcome: { saved: false, reason: "ActAs refused it (HTTP 403, forbidden)." },
    });
  });

  it("never shows a reply without a /new/ path as saved", () => {
    expect(addSecretAfterSave(fields, { path: null, reason: null })).toEqual({
      ...fields,
      outcome: { saved: false, reason: ADD_SECRET_NO_PATH },
    });
    expect(addSecretAfterSave(fields, null).outcome).toEqual({
      saved: false,
      reason: ADD_SECRET_UNREACHABLE,
    });
  });

  it("clears the fields only when it saved to /new/", () => {
    expect(addSecretAfterSave(fields, { path: "/new/20261102-3fa9", reason: null })).toEqual({
      value: "",
      note: "",
      outcome: { saved: true, text: "Saved to /new/20261102-3fa9" },
    });
  });
});
