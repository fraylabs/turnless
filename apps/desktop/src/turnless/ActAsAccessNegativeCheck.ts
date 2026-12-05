import { randomUUID } from "node:crypto";

export type NegativeCheckResult = { performed: true; passed: boolean; status: number | null; reason: string };

/** One read-only request with a synthetic non-roster seat and deliberately invalid bearer. */
export async function checkActAsRejectsSyntheticSeat(
  apiUrl: string,
  installationId: string,
  activeSeatIds: readonly string[],
  fetchImpl: typeof fetch = fetch,
): Promise<NegativeCheckResult> {
  if (!/^[a-f0-9]{64}$/.test(installationId))
    return { performed: true, passed: false, status: null, reason: "invalid-installation-id" };
  let origin: string;
  try {
    const parsed = new URL(apiUrl);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash)
      return { performed: true, passed: false, status: null, reason: "invalid-configured-api" };
    origin = parsed.origin;
  } catch {
    return { performed: true, passed: false, status: null, reason: "invalid-configured-api" };
  }
  try {
    const active = new Set(activeSeatIds);
    let syntheticSeatId: string;
    do { syntheticSeatId = randomUUID(); } while (active.has(syntheticSeatId));
    const response = await fetchImpl(origin + "/api/v1/agent-access/self", {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        Authorization: "Bearer turnless-synthetic-invalid-credential",
        "X-Turnless-Seat-Id": syntheticSeatId,
        "X-Turnless-Installation-Id": installationId,
      },
    });
    return { performed: true, passed: response.status === 401, status: response.status,
      reason: response.status === 401 ? "synthetic-seat-rejected" : "unexpected-status" };
  } catch {
    return { performed: true, passed: false, status: null, reason: "unavailable" };
  }
}
