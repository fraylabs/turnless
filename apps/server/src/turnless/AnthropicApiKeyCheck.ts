// @effect-diagnostics nodeBuiltinImport:off
export type AnthropicApiKeyCheckStatus = "connected" | "rejected" | "network-error";

const MODELS_URL = "https://api.anthropic.com/v1/models";
const ANTHROPIC_VERSION = "2023-06-01";

/** Validate a key with a free, read-only Anthropic request. Never read or log the response body. */
export async function checkAnthropicApiKey(
  apiKey: string,
  request: typeof fetch = fetch,
): Promise<AnthropicApiKeyCheckStatus> {
  try {
    const response = await request(MODELS_URL, {
      method: "GET",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 200) return "connected";
    if (response.status === 401 || response.status === 403) return "rejected";
    return "network-error";
  } catch {
    return "network-error";
  }
}
