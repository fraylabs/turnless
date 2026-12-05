// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { describe, expect, it } from "vite-plus/test";

import { maskSecrets } from "./maskSecrets.ts";

describe("maskSecrets", () => {
  it("hides keys and tokens by shape, keeping only a short prefix", () => {
    const masked = maskSecrets(
      "stripe " +
        ["sk", "live", "51HxYzAbCdEfGhIjKlMn"].join("_") +
        " and gh " +
        ["ghp", "abcdefghijklmnopqrstuvwxyz0123"].join("_") +
        " aws " +
        ["AK", "IA", "ABCDEFGHIJKLMNOP"].join(""),
    );
    expect(masked).not.toContain("51HxYzAbCdEfGhIjKlMn");
    expect(masked).not.toContain("abcdefghijklmnopqrstuvwxyz0123");
    expect(masked).not.toContain("ABCDEFGHIJKLMNOP");
    expect(masked).toContain("sk_l••••");
  });

  it("hides labelled values and private key blocks", () => {
    expect(maskSecrets("password: hunter2hunter2")).toBe("password: hunt••••");
    expect(maskSecrets('api_key="abcd1234efgh5678"')).toBe('api_key="abcd••••"');
    expect(
      maskSecrets(
        ["-----BEGIN", "PRIVATE KEY-----"].join(" ") +
          "\nMIIabc\n" +
          ["-----END", "PRIVATE KEY-----"].join(" "),
      ),
    ).not.toContain("MIIabc");
  });

  it("leaves hashes, UUIDs and ordinary prose alone", () => {
    const sha = "52a253a1de3e1e4f84208d0c818c473d72f2eda044ba8f3c54db87015db06a8c";
    const text = `SHA256 ${sha}, thread 00000000-0000-4000-8000-000000000003, all good.`;
    expect(maskSecrets(text)).toBe(text);
  });

  it("leaves Board IDs and slugs alone but still hides long tokens", () => {
    const ids = "ping-claude-2026-10-06T04-20-00Z and memory-trial-seat-1-for-dev-checks-now";
    expect(maskSecrets(ids)).toBe(ids);
    expect(maskSecrets("token abcdEFGH1234ijklMNOP5678qrstUVWX9012")).toContain("••••");
  });

  it("hides URL credentials and secrets named by a label, even when they're plain hex", () => {
    expect(maskSecrets("Deploy to https://admin:hunter2pass@api.example.com/v1 failed")).toBe(
      "Deploy to https://admin:••••@api.example.com/v1 failed",
    );
    const hex = "3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c";
    expect(maskSecrets(`token: ${hex}`)).toBe("token: 3f9a••••");
    expect(maskSecrets(`api key ${hex}`)).toBe("api key 3f9a••••");
    expect(maskSecrets(`the webhook secret is ${hex}`)).toBe("the webhook secret is 3f9a••••");
  });

  it("leaves ordinary IDs, paths, hashes and prose alone", () => {
    const text = [
      "commit 3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a landed",
      "see https://github.com/example/acme/actions/runs/37607043950",
      "wrote ~/coding/project/.turnless/work/report.md",
      "the secret is somewhere in Settings",
      "access key rotation is due",
    ].join("\n");
    expect(maskSecrets(text)).toBe(text);
  });
});
