import type { ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const fill = vi.hoisted(() => ({
  capability: undefined as { url: string; token: string } | undefined,
}));
vi.mock("../mcp/McpProviderSession.ts", () => ({
  readSeatActAsVault: () => ({ url: "http://127.0.0.1:1/vault", token: "fake-broker-token-0000" }),
  readActAsVaultFill: () => fill.capability,
}));

const { checkSeatVaultUse, readSeatCardField, readSeatVault, writeSeatVault, mergeSeatTotp, mergeSeatBackupCodes } = await import(
  "./seatVault.ts"
);
const { withRunHolds } = await import("../mcp/agentRunSeats.ts");
const seat = "seat-a" as ThreadId;

const reply = (status: number, body: unknown) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );

afterEach(() => vi.unstubAllGlobals());

describe("seat vault", () => {
  it("refuses a partial replacement before writing and allows a matching list", async () => {
    const calls: Record<string,unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
      const request=JSON.parse(String(init.body)) as Record<string,unknown>;
      calls.push(request);
      return new Response(JSON.stringify({result:request.operation === "read" ? {field:"backupCodes",value:"OLD-A\nOLD-B\nOLD-C"} : {saved:true,path:"/co/x/login"}}));
    }));
    await expect(mergeSeatBackupCodes(seat,"/co/x/login",["NEW-A","NEW-B"])).rejects.toMatchObject({code:"vault_backup_count_mismatch"});
    expect(calls).toHaveLength(1);
    await mergeSeatBackupCodes(seat,"/co/x/login",["NEW-A","NEW-B","NEW-C"]);
    expect(calls.at(-1)).toEqual({operation:"write",path:"/co/x/login",kind:"login",merge:true,value:{backupCodes:["NEW-A","NEW-B","NEW-C"]}});
  });
  it("merges TOTP with the seat's bearer and requires a matching save acknowledgement", async () => {
    reply(200, {result:{saved:true,path:"/co/x/login"}});
    await mergeSeatTotp(seat,"/co/x/login","JBSWY3DPEHPK3PXP");
    const [, init] = vi.mocked(fetch).mock.calls[0]!;
    expect((init!.headers as Record<string,string>).Authorization).toBe("Bearer fake-broker-token-0000");
    expect(JSON.parse(String(init!.body))).toEqual({operation:"write",path:"/co/x/login",kind:"login",merge:true,value:{totp:"JBSWY3DPEHPK3PXP"}});
    reply(200, {result:{saved:true,path:"/co/other/login"}});
    await expect(mergeSeatTotp(seat,"/co/x/login","JBSWY3DPEHPK3PXP")).rejects.toMatchObject({code:"vault_write_unconfirmed"});
  });
  it("asks ActAs whether the seat may use an item, past a run's vault list (#99)", async () => {
    reply(200, { result: { allowed: true, path: "/co/x/login" } });
    await withRunHolds({ sites: ["x"], vaultPaths: ["/co/other/"] }, () =>
      checkSeatVaultUse(seat, "/co/x/login", "reveal"),
    );
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]!.body))).toEqual({
      operation: "use-check",
      path: "/co/x/login",
      action: "reveal",
    });
    reply(200, { result: { allowed: true, path: "/co/x/login" } });
    await checkSeatVaultUse(seat, "/co/x/login", "reveal", "password");
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]!.body))).toEqual({
      operation: "use-check",
      path: "/co/x/login",
      action: "reveal",
      field: "password",
    });
    reply(200, { result: { allowed: true, path: "/co/other/login" } });
    await expect(checkSeatVaultUse(seat, "/co/x/login", "reveal")).rejects.toMatchObject({
      code: "vault_response_invalid",
    });
    reply(403, { error: "refused", reasonCategory: "host_grant", reasonCode: "seat_vault_denied" });
    await expect(checkSeatVaultUse(seat, "/co/x/login", "reveal")).rejects.toMatchObject({
      code: "vault_host_grant",
      reason: "seat_vault_denied",
    });
  });


  it("keeps ActAs's fixed refusal code so the seat can say which check stopped it", async () => {
    reply(403, { error: "refused", reasonCategory: "upstream_rejected", reasonCode: "path_retired" });
    await expect(writeSeatVault(seat, "/co/x/login-next", "v")).rejects.toMatchObject({
      code: "vault_upstream_rejected",
      reason: "path_retired",
    });
    reply(403, { error: "refused", reasonCategory: "upstream_rejected", reasonCode: "Not A Code" });
    await expect(writeSeatVault(seat, "/co/x/login-next", "v")).rejects.toMatchObject({
      reason: undefined,
    });
  });


  it("reads a card field only with the fill capability, never the seat's own token", async () => {
    fill.capability = undefined;
    reply(200, { result: { field: "number", value: "4242424242424242" } });
    await expect(readSeatCardField(seat, "/co/x/card", "number")).rejects.toMatchObject({
      code: "vault_unavailable",
    });
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();

    fill.capability = { url: "http://127.0.0.1:1/vault", token: "seat-a.fill-token" };
    reply(200, { result: { field: "number", value: "4242424242424242" } });
    expect(await readSeatCardField(seat, "/co/x/card", "number")).toBe("4242424242424242");
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:1/vault");
    expect((init!.headers as Record<string, string>).Authorization).toBe(
      "Bearer seat-a.fill-token",
    );
    expect(JSON.parse(String(init!.body))).toEqual({
      operation: "card-field",
      path: "/co/x/card",
      field: "number",
    });
    fill.capability = undefined;
  });
});
