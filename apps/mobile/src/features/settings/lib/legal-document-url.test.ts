import { describe, expect, it } from "vite-plus/test";

import { isLegalDocumentUrl, T3_CODE_LICENSE_URL } from "./legal-document-url";

describe("isLegalDocumentUrl", () => {
  it.each([
    "https://turnless.sh/legal",
    "https://turnless.sh/legal/",
    "https://turnless.sh/privacy?source=app",
    "https://turnless.sh/terms#updates",
    "https://turnless.sh/security",
    T3_CODE_LICENSE_URL,
  ])("allows a configured legal document: %s", (url) => {
    expect(isLegalDocumentUrl(url)).toBe(true);
  });

  it.each([
    "https://turnless.sh/download",
    "https://t3.codes/legal",
    "https://example.com/legal",
    "javascript:alert(1)",
    "not-a-url",
  ])("rejects a URL outside the legal-document allowlist: %s", (url) => {
    expect(isLegalDocumentUrl(url)).toBe(false);
  });
});
