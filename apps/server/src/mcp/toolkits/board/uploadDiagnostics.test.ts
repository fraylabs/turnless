import { expect, it, vi } from "vite-plus/test";
import { reportUploadError } from "./uploadDiagnostics.ts";

it("does not mistake a multiline error message for a stack frame", () => {
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  try {
    const error = new Error("problem\n    at Fake (/private/secret)");
    error.stack = `${String(error)}\n    at actual (/private/file)`;
    reportUploadError("staging_failed", error);
    expect(warning).toHaveBeenCalledWith("Browser upload staging_failed: Error at actual.");
    error.message = "changed";
    reportUploadError("staging_failed", error);
    expect(warning).toHaveBeenLastCalledWith("Browser upload staging_failed: Error.");
  } finally { warning.mockRestore(); }
});
