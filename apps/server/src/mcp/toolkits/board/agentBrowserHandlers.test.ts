// @effect-diagnostics nodeBuiltinImport:off - the real site config is a temporary file.
import { describe, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { McpSchema, McpServer } from "effect/unstable/ai";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { ServerConfig } from "../../../config.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { originPatterns } from "../../../agentBrowser/profile.ts";

const browserTest = vi.hoisted(() => {
  const snapshots = new Map<string, {cleanup: () => Promise<void>}>();
  return { manager: { page: vi.fn(), note: vi.fn(), retainUpload: vi.fn(async (_company: string, _tab: number, value: {selectionId: string; cleanup: () => Promise<void>}) => { snapshots.set(value.selectionId, value); }), releaseUpload: vi.fn(async (_company: string, _tab: number, id: string) => { const value = snapshots.get(id); if (value) { await value.cleanup(); snapshots.delete(id); } }), takeLaunches: () => [] } };
});

vi.mock("../../../agentBrowser/service.ts", () => ({ agentBrowserFor: () => browserTest.manager }));

import { AgentBrowserError } from "../../../agentBrowser/AgentBrowserManager.ts";
import { SeatVaultError } from "../../../agentBrowser/seatVault.ts";
import { agentBrowserHandlers, toolError } from "./agentBrowserHandlers.ts";
import { ComputerUseSecretProviderFailure, registerComputerUseSecretProvider } from "./computerUse.ts";
import { readComputerUsePurposeConfig } from "./computerUsePurposeConfig.ts";
import { __testing as mcpTesting } from "../../McpHttpServer.ts";
import { UploadSnapshotJournal } from "../../../agentBrowser/uploadSnapshotJournal.ts";
import { workspacePath } from "../../../coordination/workspaceDir.ts";

describe("vault refusals", () => {
  it("refuses a mail-code handle before requesting mail when no provider is available", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "code-handler-"));
    fs.writeFileSync(path.join(stateDir, "computer-use.json"), JSON.stringify({ sites: { example: { accountRef: "test", runsOn: "turnless-browser", startUrl: "https://example.test", allowedOrigins: ["https://example.test"], vaultPaths: { login: "/example/login" }, verification: { kind: "code", connection: "synthetic-codes", inboxId: "inbox_synthetic_01", sender: "test@example.test", subject: "Synthetic" } } } }));
    const invocation: McpInvocationContext.McpInvocationScope = { environmentId: EnvironmentId.make("env-test"), threadId: ThreadId.make("seat-test"), providerSessionId: "session", providerInstanceId: ProviderInstanceId.make("claude"), capabilities: new Set(), issuedAt: 1 };
    registerComputerUseSecretProvider(undefined);
    try {
      const result = await Effect.runPromise(agentBrowserHandlers.browser_secret_create({ site: "example", kind: "code" }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation), Effect.provideService(ServerConfig, { stateDir } as never), Effect.provideService(ProjectionSnapshotQuery, { getShellSnapshot: () => Effect.succeed({ threads: [{ id: invocation.threadId, projectId: "project", title: "Seat" }] }) } as never), Effect.flip));
      expect(result).toMatchObject({ code: "code_unavailable", message: expect.stringContaining("no email should be requested") });
    } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
  });
  it.each([["CODE_MESSAGE_HELD", "mail_code_unavailable"], [undefined, "connection_not_granted"]] as const)("preserves mail-code refusal through the handler", async (providerCode, category) => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "code-handler-"));
    fs.writeFileSync(path.join(stateDir, "computer-use.json"), JSON.stringify({ sites: { example: {
      accountRef: "test", runsOn: "turnless-browser", startUrl: "https://example.test", allowedOrigins: ["https://example.test"], vaultPaths: { login: "/example/login" },
      verification: { kind: "code", connection: "synthetic-codes", inboxId: "inbox_synthetic_01", sender: "test@example.test", subject: "Synthetic" },
    } } }));
    const invocation: McpInvocationContext.McpInvocationScope = { environmentId: EnvironmentId.make("env-test"), threadId: ThreadId.make("seat-test"), providerSessionId: "session", providerInstanceId: ProviderInstanceId.make("claude"), capabilities: new Set(), issuedAt: 1 };
    registerComputerUseSecretProvider({ create: async () => ({ providerHandle: "fixture" }), revoke: async () => true,
      consume: async (_handle: string, signal?: AbortSignal) => { expect(signal).toBeInstanceOf(AbortSignal); throw new ComputerUseSecretProviderFailure(category, undefined, providerCode ? { code: providerCode } : undefined); } } as never);
    browserTest.manager.page.mockResolvedValueOnce({ tabId: 7, nonce: "n", type: "text", origin: "https://example.test" });
    const services = { getShellSnapshot: () => Effect.succeed({ threads: [{ id: invocation.threadId, projectId: "project", title: "Seat" }] }) };
    try {
      const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation), Effect.provideService(ServerConfig, { stateDir } as never), Effect.provideService(ProjectionSnapshotQuery, services as never));
      const created = await Effect.runPromise(provide(agentBrowserHandlers.browser_secret_create({ site: "example", kind: "code" })) as never) as { handle: string };
      const result = await Effect.runPromise(provide(agentBrowserHandlers.browser_secret_fill({ handle: created.handle })).pipe(Effect.flip) as never);
      expect(result).toMatchObject(providerCode ? { code: providerCode, message: expect.stringContaining(providerCode) } : { code: "code_lookup_failed", message: expect.stringContaining(category) });
    } finally { registerComputerUseSecretProvider(undefined); browserTest.manager.page.mockReset(); fs.rmSync(stateDir, { recursive: true, force: true }); }
  });
  it("shows safe geometry details in the browser refusal", () => {
    const detail = "size_zero dx=2 dy=5 width=0 height=20";
    expect(toolError(new AgentBrowserError("target_geometry_invalid", "target_geometry_invalid", detail))).toMatchObject({code:"target_geometry_invalid",message:`The target's geometry is invalid. Inspect the page before any further action. (${detail})`});
  });
  it("describes when enrollment screenshot masking ends", () => {
    const source = fs.readFileSync(new URL("./agentBrowserTool.ts", import.meta.url), "utf8");
    const capture = source.slice(source.indexOf("export const BrowserKeyCaptureTool"));
    expect(capture).toContain("until navigation or reload");
    expect(capture).not.toContain("until all the site's tabs close");
  });
  it("preserves a typing mismatch with only length details", () => {
    for (const code of ["select_may_have_landed", "key_may_have_landed", "scroll_may_have_landed", "drag_may_have_landed", "select_observed_unverified"]) {
      expect(toolError(new AgentBrowserError(code, code)).message).toContain("Take a screenshot");
    }
    expect(toolError(new AgentBrowserError("select_target_changed", "select_target_changed", 'Selected option: "Other"')).message).toContain('Selected option: "Other"');
    expect(toolError(new AgentBrowserError("typing_mismatch", "typing_mismatch", "expected length 10, actual length 12")))
      .toMatchObject({ code: "typing_mismatch", message: "The field text differs from the requested text. Take a screenshot and carry on from what the page shows. (expected length 10, actual length 12)" });
  });
  it("reports uncertain partial typing without suggesting an automatic retry", () => {
    expect(toolError(new AgentBrowserError("typing_may_have_landed", "typing_may_have_landed")))
      .toMatchObject({ code: "typing_may_have_landed", message: "Some text may have been typed; inspect the field before doing anything else." });
  });
  it("names the vault refusal code", () => {
    expect(toolError(new SeatVaultError("vault_host_grant")).message).toContain(
      "(vault_host_grant)",
    );
  });
});

describe("trusted click refusals", () => {
  it("tells seats to use a left click", () => {
    expect(toolError(new AgentBrowserError("target_button_unsupported", "target_button_unsupported"))).toMatchObject({code:"target_button_unsupported",message:"Right and middle clicks are not supported; use a left click."});
    const source = fs.readFileSync(new URL("./agentBrowserTool.ts", import.meta.url), "utf8");
    expect(source).toContain("Right and middle clicks are not supported (target_button_unsupported).");
  });
  it("explains a changed viewport and includes the dimensions", () => {
    expect(toolError(new AgentBrowserError("viewport_changed", "viewport_changed", "screenshot=1200x897 viewport=1200x841"))).toMatchObject({code:"viewport_changed",message:"The viewport changed since the screenshot; take a fresh screenshot before clicking. (screenshot=1200x897 viewport=1200x841)"});
  });
  it.each([["click", "click_may_have_landed", "The click may have landed. Take a screenshot to see whether it did before clicking again."], ["key", "key_sent_debugger_busy", "Key events reached the page, but the browser could not attach for the click. Take a screenshot and carry on from what the page shows."]])("preserves %s refusal through its handler", async (kind, code, message) => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "click-handler-"));
    fs.writeFileSync(path.join(stateDir, "computer-use.json"), JSON.stringify({sites:{example:{accountRef:"test", runsOn:"turnless-browser", startUrl:"https://example.test", allowedOrigins:["https://example.test"], vaultPaths:{login:"/example/login"}}}}));
    const invocation: McpInvocationContext.McpInvocationScope = {environmentId:EnvironmentId.make("env-test"), threadId:ThreadId.make("seat-test"), providerSessionId:"session", providerInstanceId:ProviderInstanceId.make("claude"), capabilities:new Set(), issuedAt:1};
    browserTest.manager.page.mockRejectedValueOnce(new AgentBrowserError(code, code));
    try {
      const step = (kind === "click" ? agentBrowserHandlers.browser_click({site:"example", x:1, y:2}) : agentBrowserHandlers.browser_key({site:"example", key:"Enter"})) as unknown as ReturnType<typeof agentBrowserHandlers.browser_click>;
      const response = await Effect.runPromise(step.pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation), Effect.provideService(ServerConfig, {stateDir} as never), Effect.provideService(ProjectionSnapshotQuery, {getShellSnapshot: () => Effect.succeed({threads:[{id:invocation.threadId, projectId:"project", title:"Seat"}]})} as never), Effect.flip));
      expect(response).toMatchObject({code, message});
    } finally { fs.rmSync(stateDir, {recursive:true, force:true}); }
  });
  it.each([
    ["target_changed", "The target changed. Inspect the page before any further action."],
    ["debugger_busy", "The browser could not attach for this step. Try it again."],
    ["click_may_have_landed", "The click may have landed. Take a screenshot to see whether it did before clicking again."],
  ])("preserves the guidance for %s", (code, message) => {
    expect(toolError(new AgentBrowserError(code, code))).toMatchObject({ code, message });
  });
});

describe("browser timeouts", () => {
  it.each(["own", "other", "missing", "notdir", "loop", "other-notdir"] as const)("checks the calling seat's registered worktree (%s)", async (which) => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "upload-state-"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-project-"));
    const ownTree = fs.mkdtempSync(path.join(os.tmpdir(), "upload-own-worktree-"));
    const otherTree = path.join(root, "another-seat");
    fs.mkdirSync(otherTree); fs.writeFileSync(path.join(ownTree, "own.txt"), "dummy"); fs.writeFileSync(path.join(otherTree, "other.txt"), "dummy"); fs.writeFileSync(path.join(root,"project.txt"),"dummy");
    fs.symlinkSync("loop",path.join(ownTree,"loop"));
    fs.writeFileSync(path.join(state,"computer-use.json"),JSON.stringify({sites:{example:{accountRef:"test",runsOn:"turnless-browser",startUrl:"https://example.test",allowedOrigins:["https://example.test"],vaultPaths:{login:"/example/login"}}}}));
    Object.assign(browserTest.manager,{uploadJournal:new UploadSnapshotJournal(state)});
    const invocation: McpInvocationContext.McpInvocationScope = {environmentId:EnvironmentId.make("env-test"),threadId:ThreadId.make("seat-test"),providerSessionId:"session",providerInstanceId:ProviderInstanceId.make("claude"),capabilities:new Set(),issuedAt:1};
    const services = {getShellSnapshot:()=>Effect.succeed({threads:[{id:invocation.threadId,projectId:"project",title:"Seat",worktreePath:which === "missing" ? path.join(ownTree,"missing") : which === "notdir" ? path.join(ownTree,"own.txt","child") : which === "loop" ? path.join(ownTree,"loop") : ownTree},{id:"other-seat",projectId:"project",worktreePath:which === "other-notdir" ? path.join(otherTree,"other.txt","child") : otherTree}],projects:[{id:"project",workspaceRoot:root}]})};
    browserTest.manager.page.mockResolvedValueOnce({tabId:7,origin:"https://example.test"});
    if (which !== "other") browserTest.manager.page.mockResolvedValueOnce({names:[which === "own" ? "own.txt" : "project.txt"],count:1});
    try {
      const call = agentBrowserHandlers.browser_upload({site:"example",x:1,y:2,paths:[which === "own" ? path.join(ownTree,"own.txt") : which === "other" ? path.join(otherTree,"other.txt") : path.join(root,"project.txt")]}).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext,invocation),Effect.provideService(ServerConfig,{stateDir:state} as never),Effect.provideService(ProjectionSnapshotQuery,services as never));
      if (which !== "other") expect(await Effect.runPromise(call)).toEqual({names:[which === "own" ? "own.txt" : "project.txt"],count:1});
      else { expect(await Effect.runPromise(call.pipe(Effect.flip))).toMatchObject({code:"path_outside_project"}); expect(browserTest.manager.page.mock.calls.some((entry) => entry[1] === "upload")).toBe(false); }
    } finally { browserTest.manager.page.mockReset(); for (const dir of [state,root,ownTree]) fs.rmSync(dir,{recursive:true,force:true}); }
  });
  it("reports an unfinished remote output as a user refusal", async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(),"upload-state-"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(),"upload-remote-project-"));
    const jobId = "rj-20261018000100-ab12cd", outputDir = workspacePath(root,"work","remote",jobId);
    const output = path.join(outputDir,"outputs","artifact.txt");
    fs.mkdirSync(path.dirname(output),{recursive:true}); fs.writeFileSync(output,"dummy");
    fs.writeFileSync(path.join(outputDir,"job.json"),JSON.stringify({id:jobId,requestedBy:"seat-test",state:"running",outputDir}));
    fs.writeFileSync(path.join(state,"computer-use.json"),JSON.stringify({sites:{example:{accountRef:"test",runsOn:"turnless-browser",startUrl:"https://example.test",allowedOrigins:["https://example.test"],vaultPaths:{login:"/example/login"}}}}));
    Object.assign(browserTest.manager,{uploadJournal:new UploadSnapshotJournal(state)});
    const invocation: McpInvocationContext.McpInvocationScope = {environmentId:EnvironmentId.make("env-test"),threadId:ThreadId.make("seat-test"),providerSessionId:"session",providerInstanceId:ProviderInstanceId.make("claude"),capabilities:new Set(),issuedAt:1};
    browserTest.manager.page.mockResolvedValueOnce({tabId:7,origin:"https://example.test"});
    try {
      const response = await Effect.runPromise(agentBrowserHandlers.browser_upload({site:"example",x:1,y:2,paths:[output]}).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext,invocation),Effect.provideService(ServerConfig,{stateDir:state} as never),
        Effect.provideService(ProjectionSnapshotQuery,{getShellSnapshot:()=>Effect.succeed({threads:[{id:invocation.threadId,projectId:"project",title:"Seat"}],projects:[{id:"project",workspaceRoot:root}]})} as never),Effect.flip));
      expect(response).toMatchObject({code:"remote_output_not_owned",message:"Choose a completed remote job output created by this seat."});
    } finally { browserTest.manager.page.mockReset(); fs.rmSync(root,{recursive:true,force:true}); fs.rmSync(state,{recursive:true,force:true}); }
  });
  it.each([
    ["", "path_not_regular", "Choose a regular file inside this seat's project or its own registered worktree."],
    ["a\u0000b", "path_not_regular", "Choose a regular file inside this seat's project or its own registered worktree."],
    [".env", "path_denied", "That file is blocked by the sensitive-file policy. Choose an allowed project file."],
    ["../outside.txt", "path_outside_project", "Choose a file inside this seat's project or its own registered worktree."],
    ["directory", "path_not_regular", "Choose a regular file inside this seat's project or its own registered worktree."],
  ])("returns a specific refusal for %s", async (requested, code, message) => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "upload-state-"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-path-handler-"));
    Object.assign(browserTest.manager,{uploadJournal:new UploadSnapshotJournal(state)});
    fs.writeFileSync(path.join(root,".env"),"dummy"); fs.mkdirSync(path.join(root,"directory"));
    fs.writeFileSync(path.join(root,"computer-use.json"),JSON.stringify({sites:{example:{accountRef:"test",runsOn:"turnless-browser",startUrl:"https://example.test",allowedOrigins:["https://example.test"],vaultPaths:{login:"/example/login"}}}}));
    const invocation: McpInvocationContext.McpInvocationScope = {environmentId:EnvironmentId.make("env-test"),threadId:ThreadId.make("seat-test"),providerSessionId:"session",providerInstanceId:ProviderInstanceId.make("claude"),capabilities:new Set(),issuedAt:1};
    browserTest.manager.page.mockResolvedValueOnce({tabId:7,origin:"https://example.test"});
    try {
      const response = await Effect.runPromise(agentBrowserHandlers.browser_upload({site:"example",x:1,y:2,paths:[requested]}).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext,invocation),Effect.provideService(ServerConfig,{stateDir:root} as never),
        Effect.provideService(ProjectionSnapshotQuery,{getShellSnapshot:()=>Effect.succeed({threads:[{id:invocation.threadId,projectId:"project",title:"Seat"}],projects:[{id:"project",workspaceRoot:root}]})} as never),Effect.flip));
      expect(response).toMatchObject({code,message});
      expect((fs.existsSync(path.join(state,"agent-browser-upload-files")) && fs.readdirSync(path.join(state,"agent-browser-upload-files")).some((name) => name.startsWith(".turnless-upload-")))).toBe(false);
      expect(fs.readdirSync(path.join(state,"agent-browser-upload-journal"))).toEqual([]);
    } finally { browserTest.manager.page.mockReset(); fs.rmSync(root,{recursive:true,force:true}); fs.rmSync(state,{recursive:true,force:true}); }
  });
  it("refuses a full snapshot cap before issuing a browser upload", async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "upload-state-"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-cap-handler-"));
    Object.assign(browserTest.manager,{uploadJournal:new UploadSnapshotJournal(state)});
    fs.writeFileSync(path.join(root,"example.txt"),"fixture");
    fs.writeFileSync(path.join(root,"computer-use.json"),JSON.stringify({sites:{example:{accountRef:"test",runsOn:"turnless-browser",startUrl:"https://example.test",allowedOrigins:["https://example.test"],vaultPaths:{login:"/example/login"}}}}));
    const invocation: McpInvocationContext.McpInvocationScope = {environmentId:EnvironmentId.make("env-test"),threadId:ThreadId.make("seat-test"),providerSessionId:"session",providerInstanceId:ProviderInstanceId.make("claude"),capabilities:new Set(),issuedAt:1};
    browserTest.manager.page.mockResolvedValueOnce({tabId:7,origin:"https://example.test"});
    browserTest.manager.retainUpload.mockRejectedValueOnce(new Error("upload_snapshot_limit"));
    try {
      const response = await Effect.runPromise(agentBrowserHandlers.browser_upload({site:"example",x:1,y:2,paths:["example.txt"]}).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext,invocation),Effect.provideService(ServerConfig,{stateDir:root} as never),
        Effect.provideService(ProjectionSnapshotQuery,{getShellSnapshot:()=>Effect.succeed({threads:[{id:invocation.threadId,projectId:"project",title:"Seat"}],projects:[{id:"project",workspaceRoot:root}]})} as never),Effect.flip));
      expect(response.code).toBe("upload_snapshot_limit");
      expect(browserTest.manager.page.mock.calls.some((call) => call[1] === "upload")).toBe(false);
      expect((fs.existsSync(path.join(state,"agent-browser-upload-files")) && fs.readdirSync(path.join(state,"agent-browser-upload-files")).some((name) => name.startsWith(".turnless-upload-")))).toBe(false);
      expect(fs.readdirSync(path.join(state,"agent-browser-upload-journal"))).toEqual([]);
    } finally { browserTest.manager.page.mockReset(); fs.rmSync(root,{recursive:true,force:true}); fs.rmSync(state,{recursive:true,force:true}); }
  });
  it("blocks upload alone while recovery is unresolved and succeeds after a clean restart", async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "upload-state-"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-recovery-handler-"));
    const orphan = new UploadSnapshotJournal(state).create(root);
    fs.writeFileSync(path.join(orphan.directory,".owner"),"tampered");
    Object.assign(browserTest.manager,{uploadJournal:new UploadSnapshotJournal(state)});
    fs.writeFileSync(path.join(root,"example.txt"),"fixture");
    fs.writeFileSync(path.join(root,"computer-use.json"),JSON.stringify({sites:{example:{accountRef:"test",runsOn:"turnless-browser",startUrl:"https://example.test",allowedOrigins:["https://example.test"],vaultPaths:{login:"/example/login"}}}}));
    const invocation: McpInvocationContext.McpInvocationScope = {environmentId:EnvironmentId.make("env-test"),threadId:ThreadId.make("seat-test"),providerSessionId:"session",providerInstanceId:ProviderInstanceId.make("claude"),capabilities:new Set(),issuedAt:1};
    const services = {getShellSnapshot:()=>Effect.succeed({threads:[{id:invocation.threadId,projectId:"project",title:"Seat"}],projects:[{id:"project",workspaceRoot:root}]})};
    const run = () => agentBrowserHandlers.browser_upload({site:"example",x:1,y:2,paths:["example.txt"]}).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext,invocation),Effect.provideService(ServerConfig,{stateDir:root} as never),
      Effect.provideService(ProjectionSnapshotQuery,services as never));
    browserTest.manager.page.mockResolvedValueOnce({tabId:7,origin:"https://example.test"});
    try {
      expect(await Effect.runPromise(run().pipe(Effect.flip))).toMatchObject({code:"upload_recovery_failed"});
      expect(fs.existsSync(orphan.directory)).toBe(true);
      fs.writeFileSync(path.join(orphan.directory,".owner"),path.basename(orphan.directory).slice(".turnless-upload-".length));
      Object.assign(browserTest.manager,{uploadJournal:new UploadSnapshotJournal(state)});
      expect(fs.existsSync(orphan.directory)).toBe(false);
      browserTest.manager.page.mockResolvedValueOnce({tabId:7,origin:"https://example.test"}).mockResolvedValueOnce({names:["example.txt"],count:1});
      expect(await Effect.runPromise(run())).toMatchObject({names:["example.txt"],count:1});
    } finally { browserTest.manager.page.mockReset(); fs.rmSync(root,{recursive:true,force:true}); fs.rmSync(state,{recursive:true,force:true}); }
  });
  it.each([
    ["file_input_unresolved", "No uniquely associated file input was found at that point."],
    ["file_chooser_not_opened", "The button did not open one file chooser. Inspect the page before continuing."],
    ["chooser_input_unsupported", "The chooser could not be matched to an input in the main document. The click may have changed the page; inspect it before continuing."],
    ["upload_tab_closed", "The upload's browser tab was closed after an interrupted or uncertain chooser action. Inspect before retrying."],
    ["submit_pending", "One submit at a time: take a screenshot to see the last one first."],
  ])("cleans a snapshot on definite %s refusal", async (code, message) => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "upload-state-"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-refusal-"));
    Object.assign(browserTest.manager, {uploadJournal:new UploadSnapshotJournal(state)});
    fs.writeFileSync(path.join(root,"example.txt"),"fixture");
    fs.writeFileSync(path.join(root,"computer-use.json"), JSON.stringify({sites:{example:{accountRef:"test",runsOn:"turnless-browser",startUrl:"https://example.test",allowedOrigins:["https://example.test"],vaultPaths:{login:"/example/login"}}}}));
    const invocation: McpInvocationContext.McpInvocationScope = {environmentId:EnvironmentId.make("env-test"),threadId:ThreadId.make("seat-test"),providerSessionId:"session",providerInstanceId:ProviderInstanceId.make("claude"),capabilities:new Set(),issuedAt:1};
    browserTest.manager.page.mockResolvedValueOnce({tabId:7,origin:"https://example.test"}).mockRejectedValueOnce(new AgentBrowserError(code, code));
    try {
      const response = await Effect.runPromise(agentBrowserHandlers.browser_upload({site:"example",x:1,y:2,paths:["example.txt"]}).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext,invocation),Effect.provideService(ServerConfig,{stateDir:root} as never),
        Effect.provideService(ProjectionSnapshotQuery,{getShellSnapshot:()=>Effect.succeed({threads:[{id:invocation.threadId,projectId:"project",title:"Seat"}],projects:[{id:"project",workspaceRoot:root}]})} as never),Effect.flip));
      expect(response.code).toBe(code);
      expect(response.message).toBe(message);
      expect((fs.existsSync(path.join(state,"agent-browser-upload-files")) && fs.readdirSync(path.join(state,"agent-browser-upload-files")).some((name) => name.startsWith(".turnless-upload-")))).toBe(false);
      expect(fs.readdirSync(path.join(state,"agent-browser-upload-journal"))).toEqual([]);
    } finally { browserTest.manager.page.mockReset(); fs.rmSync(root,{recursive:true,force:true}); fs.rmSync(state,{recursive:true,force:true}); }
  });
  it("signals an in-flight upload on interruption and removes its snapshot", async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "upload-state-"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-cancel-"));
    Object.assign(browserTest.manager, {uploadJournal:new UploadSnapshotJournal(state)});
    fs.writeFileSync(path.join(root, "example.txt"), "fixture");
    fs.writeFileSync(path.join(root, "computer-use.json"), JSON.stringify({sites:{example:{accountRef:"test", runsOn:"turnless-browser", startUrl:"https://example.test", allowedOrigins:["https://example.test"], vaultPaths:{login:"/example/login"}}}}));
    const invocation: McpInvocationContext.McpInvocationScope = {environmentId:EnvironmentId.make("env-test"), threadId:ThreadId.make("seat-test"), providerSessionId:"session", providerInstanceId:ProviderInstanceId.make("claude"), capabilities:new Set(), issuedAt:1};
    const controller = new AbortController();
    let entered!: () => void; const started = new Promise<void>((resolve) => { entered = resolve; });
    let rejectUpload!: (error: Error) => void;
    browserTest.manager.page.mockImplementation((_company: unknown, command: string) => {
      if (command === "where") return Promise.resolve({tabId: 7, origin:"https://example.test"});
      if (command === "upload") return new Promise((_resolve, reject) => { rejectUpload = reject; entered(); });
      if (command === "cancelUpload") { rejectUpload(new AgentBrowserError("upload_cancelled", "upload_cancelled")); return Promise.resolve({cancelled:true}); }
      return Promise.reject(new Error("unexpected command"));
    });
    try {
      const effect = agentBrowserHandlers.browser_upload({site:"example",x:1,y:2,paths:["example.txt"]}).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation), Effect.provideService(ServerConfig, {stateDir:root} as never),
        Effect.provideService(ProjectionSnapshotQuery, {getShellSnapshot: () => Effect.succeed({threads:[{id:invocation.threadId, projectId:"project", title:"Seat"}],projects:[{id:"project",workspaceRoot:root}]})} as never));
      const running = Effect.runPromiseExit(effect, {signal:controller.signal});
      await started; controller.abort(); await running;
      await vi.waitFor(() => expect(browserTest.manager.page).toHaveBeenCalledWith(expect.anything(), "cancelUpload", expect.objectContaining({site:"example"})));
      await vi.waitFor(() => expect((fs.existsSync(path.join(state,"agent-browser-upload-files")) && fs.readdirSync(path.join(state,"agent-browser-upload-files")).some((name) => name.startsWith(".turnless-upload-")))).toBe(false));
    } finally { browserTest.manager.page.mockReset(); fs.rmSync(root, {recursive:true, force:true}); fs.rmSync(state, {recursive:true, force:true}); }
  });
  it("reports an uncertain upload without exposing backend paths", async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "upload-state-"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-handler-"));
    Object.assign(browserTest.manager, {uploadJournal:new UploadSnapshotJournal(state)});
    fs.writeFileSync(path.join(root, "example.txt"), "fixture");
    fs.writeFileSync(path.join(root, "computer-use.json"), JSON.stringify({sites:{example:{accountRef:"test", runsOn:"turnless-browser", startUrl:"https://example.test", allowedOrigins:["https://example.test"], vaultPaths:{login:"/example/login"}}}}));
    const invocation: McpInvocationContext.McpInvocationScope = {environmentId:EnvironmentId.make("env-test"), threadId:ThreadId.make("seat-test"), providerSessionId:"session", providerInstanceId:ProviderInstanceId.make("claude"), capabilities:new Set(), issuedAt:1};
    browserTest.manager.page.mockResolvedValueOnce({tabId:7, origin:"https://example.test"}).mockRejectedValueOnce(new AgentBrowserError("browser_timeout", "browser_timeout", `${root}/example.txt`));
    try {
      const response = await Effect.runPromise(agentBrowserHandlers.browser_upload({site:"example", x:1, y:2, paths:["example.txt"]}).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(ServerConfig, {stateDir:root} as never),
        Effect.provideService(ProjectionSnapshotQuery, {getShellSnapshot: () => Effect.succeed({threads:[{id:invocation.threadId, projectId:"project", title:"Seat"}], projects:[{id:"project", workspaceRoot:root}]})} as never), Effect.flip));
      expect(response).toMatchObject({code:"upload_may_have_landed", message:"The upload may have landed; inspect the page before doing anything else."});
      expect(response.message).not.toContain(root);
    } finally { fs.rmSync(root, {recursive:true, force:true}); fs.rmSync(state, {recursive:true, force:true}); }
  });
  it.each(['cancel', 'extension'])("retains the snapshot and reports unconfirmed cleanup from %s", async (source) => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "upload-state-"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-handler-"));
    Object.assign(browserTest.manager, {uploadJournal:new UploadSnapshotJournal(state)});
    fs.writeFileSync(path.join(root, "example.txt"), "fixture");
    fs.writeFileSync(path.join(root, "computer-use.json"), JSON.stringify({sites:{example:{accountRef:"test", runsOn:"turnless-browser", startUrl:"https://example.test", allowedOrigins:["https://example.test"], vaultPaths:{login:"/example/login"}}}}));
    const invocation: McpInvocationContext.McpInvocationScope = {environmentId:EnvironmentId.make("env-test"), threadId:ThreadId.make("seat-test"), providerSessionId:"session", providerInstanceId:ProviderInstanceId.make("claude"), capabilities:new Set(), issuedAt:1};
    browserTest.manager.page.mockResolvedValueOnce({tabId:7, origin:"https://example.test"}).mockRejectedValueOnce(new AgentBrowserError(source === 'cancel' ? "browser_timeout" : "debugger_cleanup_unconfirmed", "error")).mockRejectedValueOnce(new AgentBrowserError("debugger_cleanup_unconfirmed", "debugger_cleanup_unconfirmed"));
    try {
      const response = await Effect.runPromise(agentBrowserHandlers.browser_upload({site:"example", x:1, y:2, paths:["example.txt"]}).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation), Effect.provideService(ServerConfig, {stateDir:root} as never),
        Effect.provideService(ProjectionSnapshotQuery, {getShellSnapshot: () => Effect.succeed({threads:[{id:invocation.threadId, projectId:"project", title:"Seat"}], projects:[{id:"project", workspaceRoot:root}]})} as never), Effect.flip));
      expect(response.code).toBe("debugger_cleanup_unconfirmed");
      expect(response.message).toBe("Debugger cleanup and tab closure could not be confirmed. Take a screenshot and carry on from what the page shows.");
      expect(fs.readdirSync(path.join(state,"agent-browser-upload-files")).some(name=>name.startsWith(".turnless-upload-"))).toBe(true);
    } finally { browserTest.manager.page.mockReset(); fs.rmSync(root, {recursive:true, force:true}); fs.rmSync(state, {recursive:true, force:true}); }
  });
  it("explains an off-site tab", () => {
    expect(toolError(new AgentBrowserError("tab_off_site", "tab_off_site"))).toMatchObject({
      code: "tab_off_site",
      message: "Your tab isn't on one of the site's allowed origins.",
    });
  });
  it("explains a minimized window without a generic timeout", () => {
    expect(toolError(new AgentBrowserError("window_minimized", "window_minimized"))).toMatchObject({
      code: "window_minimized",
      message: "The agent browser window is minimized; screenshots need it on screen",
    });
  });
  it("explains a confirmed off-screen window without claiming a Space was observed", () => {
    expect(toolError(new AgentBrowserError("window_not_on_screen", "window_not_on_screen"))).toMatchObject({
      code: "window_not_on_screen",
      message: "Turnless could not take a screenshot of the agent browser while its window was off screen. Bring it on screen and try again.",
    });
  });
  it("say which step hung", () => {
    for (const step of ["mask walk hung", "screenshot capture hung", "extension round-trip hung"])
      expect(
        toolError(new AgentBrowserError("browser_timeout", "browser_timeout", step)).message,
      ).toBe(`The agent browser didn't answer. (${step})`);
  });
});

describe("MCP screenshot refusal", () => {
  it("preserves screenshot refusals and registers enrollment arming through the real tool schema", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-mcp-"));
    const browserDir = path.join(stateDir, "browser");
    const binary =
      process.platform === "darwin"
        ? path.join(browserDir, "Chromium.app", "Contents", "MacOS", "Chromium")
        : path.join(browserDir, "chrome-linux", "chrome");
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, "");
    fs.writeFileSync(
      path.join(stateDir, "computer-use.json"),
      JSON.stringify({
        sites: {
          example: {
            accountRef: "test",
            runsOn: "turnless-browser",
            startUrl: "https://example.test",
            allowedOrigins: ["https://example.test"],
            vaultPaths: { login: "/example/login" },
          },
        },
      }),
    );
    const invocation: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("env-test"),
      threadId: ThreadId.make("seat-test"),
      providerSessionId: "session",
      providerInstanceId: ProviderInstanceId.make("claude"),
      capabilities: new Set(),
      issuedAt: 1,
    };
    const client = McpSchema.McpServerClient.of({
      clientId: 1,
      protocolVersion: "2025-06-18",
      initializePayload: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "browser-fixture", version: "1" },
      },
      getClient: Effect.die("unused"),
    });
    browserTest.manager.page.mockRejectedValueOnce(
      new AgentBrowserError("window_minimized", "window_minimized"),
    );
    browserTest.manager.page.mockResolvedValueOnce({ origin: "https://example.test" });
    browserTest.manager.page.mockResolvedValueOnce({ fingerprints: [], tabId: 7 });
    const mapping = {screen:[1200,897],inner:[1200,897],dpr:2,visual:[1,0,0],zoom:1,requested:[1142,815],dispatched:null,hit:null};
    browserTest.manager.page.mockResolvedValueOnce({ origin: "https://example.test" });
    browserTest.manager.page.mockResolvedValueOnce({ fingerprints: [], tabId: 7 });
    browserTest.manager.page.mockRejectedValueOnce(new AgentBrowserError("target_shrank", "target_shrank", undefined, {...mapping,hit:{tag:"private text",role:"private role"},extra:"private value"}));
    browserTest.manager.page.mockResolvedValueOnce({clicked:true, submitted:false, target:"div", mapping:{...mapping, dispatched:[1142,815], hit:{tag:"div",role:"other",ownerRole:"button"},clickObserved:true}});
    browserTest.manager.page.mockResolvedValueOnce({data:"AA==",width:1,height:1,origin:"https://x.com",url:"https://x.com/a/status/123",masked:false,blocked:{}});
    try {
      const layer = mcpTesting.agentBrowserLive.pipe(
        Layer.provideMerge(McpServer.McpServer.layer),
        Layer.provideMerge(
          Layer.succeed(ServerConfig, { stateDir, agentBrowserDir: browserDir } as never),
        ),
        Layer.provideMerge(
          Layer.succeed(ProjectionSnapshotQuery, {
            getShellSnapshot: () =>
              Effect.succeed({
                threads: [{ id: invocation.threadId, projectId: "project", title: "Seat" }],
              }),
          } as never),
        ),
        Layer.provideMerge(NodeServices.layer),
      );
      const [result, armed, backupArmed, click, successClick, successShot] = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const screenshot = yield* server
              .callTool({ name: "browser_screenshot", arguments: { site: "example" } })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
                Effect.provideService(McpSchema.McpServerClient, client),
              );
            const capture = yield* server
              .callTool({ name: "browser_key_capture_arm", arguments: { site: "example", path: "/example/login", what: "totp" } })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
                Effect.provideService(McpSchema.McpServerClient, client),
              );
            const backup = yield* server
              .callTool({ name: "browser_key_capture_arm", arguments: { site: "example", path: "/example/login", what: "backup-codes" } })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
                Effect.provideService(McpSchema.McpServerClient, client),
              );
            const click = yield* server.callTool({ name: "browser_click", arguments: { site:"example", x:1142, y:815 } }).pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
            const successClick = yield* server.callTool({ name: "browser_click", arguments: { site:"example", x:1142, y:815 } }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation), Effect.provideService(McpSchema.McpServerClient, client));
            const successShot = yield* server.callTool({ name: "browser_screenshot", arguments: { site:"example" } }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation), Effect.provideService(McpSchema.McpServerClient, client));
            return [screenshot, capture, backup, click, successClick, successShot] as const;
          }).pipe(Effect.provide(layer)),
        ),
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        code: "window_minimized",
        detail: "The agent browser window is minimized; screenshots need it on screen",
      });
      expect(armed.isError).not.toBe(true);
      expect(armed.structuredContent).toMatchObject({ armed: true });
      expect(backupArmed.isError).not.toBe(true);
      expect(backupArmed.structuredContent).toMatchObject({ armed: true });
      expect(successClick.structuredContent).toMatchObject({clicked:true, mapping:{...mapping, dispatched:[1142,815], hit:{tag:"div",role:"other",ownerRole:"button"},clickObserved:true}});
      expect(successShot.structuredContent).toMatchObject({url:"https://x.com/a/status/123"});
      expect(click.isError).toBe(true);
      expect(click.structuredContent).toMatchObject({code:"target_shrank",mapping:{...mapping,hit:{tag:"other",role:"other"}}});
      expect(click.content[0]).toMatchObject({type:"text", text:expect.stringContaining('"requested":[1142,815]')});
      expect(JSON.stringify(click)).not.toContain("private");
      expect(browserTest.manager.page).toHaveBeenCalledWith(expect.anything(), "scanEnrollment", expect.objectContaining({ site: "example", what: "totp" }));
      expect(browserTest.manager.page).toHaveBeenCalledWith(expect.anything(), "scanEnrollment", expect.objectContaining({ site: "example", what: "backup-codes" }));
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("select refusals", () => {
  it("cancels the provider lookup when the browser link handler is interrupted", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "link-handler-"));
    fs.writeFileSync(path.join(stateDir, "computer-use.json"), JSON.stringify({ sites: { example: {
      accountRef: "test", runsOn: "turnless-browser", startUrl: "https://example.test", allowedOrigins: ["https://example.test"], vaultPaths: { login: "/example/login" },
      verification: { kind: "link", connection: "synthetic-links", inboxId: "inbox_synthetic_01", sender: "test@example.test", subject: "Synthetic", urlHost: "example.test", urlPathPrefix: "/verify" },
    } } }));
    const invocation: McpInvocationContext.McpInvocationScope = { environmentId: EnvironmentId.make("env-test"), threadId: ThreadId.make("seat-test"), providerSessionId: "session", providerInstanceId: ProviderInstanceId.make("claude"), capabilities: new Set(), issuedAt: 1 };
    const controller = new AbortController(); let received: AbortSignal | undefined; let entered!: () => void; const started = new Promise<void>((resolve) => { entered = resolve; }); const revoke = vi.fn(async () => true);
    registerComputerUseSecretProvider({ create: async () => ({ providerHandle: "fixture" }), revoke,
      consume: async (_handle: string, signal?: AbortSignal) => await new Promise<Uint8Array>((_resolve, reject) => { received = signal; entered(); signal?.addEventListener("abort", () => reject(signal.reason), { once: true }); }) } as never);
    browserTest.manager.page.mockResolvedValueOnce({ origin: "https://example.test" });
    try {
      const effect = agentBrowserHandlers.browser_secret_open_link({ site: "example" }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation), Effect.provideService(ServerConfig, { stateDir } as never),
        Effect.provideService(ProjectionSnapshotQuery, { getShellSnapshot: () => Effect.succeed({ threads: [{ id: invocation.threadId, projectId: "project", title: "Seat" }] }) } as never));
      const running = Effect.runPromiseExit(effect, { signal: controller.signal }); await started; expect(received).toBeInstanceOf(AbortSignal); expect(received?.aborted).toBe(false); controller.abort(); await running; expect(received?.aborted).toBe(true);
      await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith("fixture"));
      expect(browserTest.manager.page).not.toHaveBeenCalledWith(expect.anything(), "goto", expect.anything());
    } finally { registerComputerUseSecretProvider(undefined); fs.rmSync(stateDir, { recursive: true, force: true }); }
  });
  it("delivers the exact ambiguous-option refusal through the select handler", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "select-handler-"));
    fs.writeFileSync(path.join(stateDir, "computer-use.json"), JSON.stringify({ sites: { example: {
      accountRef: "test", runsOn: "turnless-browser", startUrl: "https://example.test", allowedOrigins: ["https://example.test"], vaultPaths: { login: "/example/login" },
    } } }));
    try {
    expect(readComputerUsePurposeConfig(stateDir).config?.sites?.example?.allowedOrigins).toEqual(["https://example.test"]);
    browserTest.manager.page.mockRejectedValueOnce(new AgentBrowserError("option_ambiguous", "option_ambiguous"));
    const invocation: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("env-test"), threadId: ThreadId.make("seat-test"),
      providerSessionId: "session", providerInstanceId: ProviderInstanceId.make("claude"),
      capabilities: new Set(), issuedAt: 1,
    };
    const response = await Effect.runPromise(agentBrowserHandlers.browser_select({ site: "example", x: 1, y: 2, option: "Same" }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provideService(ServerConfig, { stateDir } as never),
      Effect.provideService(ProjectionSnapshotQuery, { getShellSnapshot: () => Effect.succeed({ threads: [{ id: invocation.threadId, projectId: "project", title: "Seat" }] }) } as never),
      Effect.flip,
    ));
    expect(response).toMatchObject({ code: "option_ambiguous", message: "More than one visible option has that exact label." });
    expect(browserTest.manager.page).toHaveBeenCalledWith(expect.anything(), "select", expect.objectContaining({ seat: "seat-test", site: "example", option: "Same", allow: originPatterns(["https://example.test"]) }));
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("keeps the specific reason for a missing or ambiguous option", () => {
    expect(toolError(new AgentBrowserError("option_not_found", "option_not_found")).message).toBe("No visible option has that exact label.");
    expect(toolError(new AgentBrowserError("option_ambiguous", "option_ambiguous")).message).toBe("More than one visible option has that exact label.");
    for (const code of [
      "select_not_found",
      "select_disabled",
      "select_multiple",
      "select_in_frame",
      "option_not_found",
      "option_disabled",
      "option_ambiguous",
    ]) {
      const refusal = toolError(new AgentBrowserError(code, code));
      expect(refusal.code).toBe(code);
      expect(refusal.message).not.toBe(`The agent browser refused (${code}).`);
    }
  });
});

describe("card refusals", () => {
  it("tell the seat it focused the wrong card box", () => {
    const error = toolError(
      new AgentBrowserError(
        "card_field_mismatch",
        "A card-number goes only into the page's cc-number card field.",
        "A card-number goes only into the page's cc-number card field.",
      ),
    );
    expect(error.code).toBe("card_field_mismatch");
    expect(error.message).toContain("card-number into the card number box");
    expect(error.message).toContain("(A card-number goes only into the page's cc-number card field.)");
  });
});
