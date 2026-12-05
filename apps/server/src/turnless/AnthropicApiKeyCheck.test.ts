import { describe, expect, it, vi } from "vite-plus/test";
import { checkAnthropicApiKey } from "./AnthropicApiKeyCheck.ts";

describe("checkAnthropicApiKey", () => {
  it("uses a read-only models request and treats HTTP 200 as connected", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));

    await expect(checkAnthropicApiKey("synthetic-key", request)).resolves.toBe("connected");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe("https://api.anthropic.com/v1/models");
    expect(request.mock.calls[0]?.[1]).toMatchObject({
      method: "GET",
      redirect: "error",
      headers: {
        "x-api-key": "synthetic-key",
        "anthropic-version": "2023-06-01",
      },
    });
  });

  it.each([401, 403])("treats HTTP %i as a rejected key", async (status) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status }));

    await expect(checkAnthropicApiKey("synthetic-key", request)).resolves.toBe("rejected");
  });

  it("treats other HTTP statuses and transport failures as network errors", async () => {
    const serverFailure = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 503 }));
    const transportFailure = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));

    await expect(checkAnthropicApiKey("synthetic-key", serverFailure)).resolves.toBe(
      "network-error",
    );
    await expect(checkAnthropicApiKey("synthetic-key", transportFailure)).resolves.toBe(
      "network-error",
    );
  });
});
