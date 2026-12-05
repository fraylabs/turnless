// @effect-diagnostics nodeBuiltinImport:off - Isolated executable fixtures, no real account.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { Tool } from "effect/unstable/ai";
import { TurnlessTool } from "../mcp/toolkits/board/tools.ts";
import guide from "../skills/guide.ts";
import {
  BOAT_SETUP,
  createBoatAvailability,
  guideForBoat,
  guideForActAs,
  probeBoat,
  remoteCommandSchema,
  withoutCommands,
} from "./BoatAvailability.ts";
import { remoteWorkspace } from "../mcp/toolkits/board/remoteRun.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});
const fixture = (script?: string | ((home: string) => string)) => {
  const home = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "boat-test-")),
  );
  folders.push(home);
  const binary = NodePath.join(home, ".ascii/bin/boat");
  if (script) {
    NodeFS.mkdirSync(NodePath.dirname(binary), { recursive: true });
    NodeFS.writeFileSync(
      binary,
      `#!${process.execPath}\n${typeof script === "function" ? script(home) : script}`,
      { mode: 0o700 },
    );
  }
  return { home, binary, environment: { HOME: home, PATH: "" } };
};
const ready = { account: { loginState: "active", status: "active" }, api: { healthy: true } };
describe("optional boat connection", () => {
  it("reprobes failed startup results on demand and shares concurrent checks", async () => {
    let time = 0;
    let calls = 0;
    const check = createBoatAvailability(
      async () => {
        calls += 1;
        return { available: calls > 1, reason: calls > 1 ? "ready" : BOAT_SETUP };
      },
      () => time,
      5_000,
    );
    expect((await check()).available).toBe(false);
    expect((await check()).available).toBe(false);
    expect(calls).toBe(1);
    time = 5_000;
    const [help, run] = await Promise.all([check(), check()]);
    expect(help.available).toBe(true);
    expect(run.available).toBe(true);
    expect(calls).toBe(2);
  });
  it("missing CLI is optional and explains setup", async () => {
    const f = fixture();
    const result = await probeBoat({ environment: f.environment });
    expect(result.available).toBe(false);
    expect(result.reason).toContain("CLI binary was not found");
  });
  it("uses the original profile in place even with a private agent HOME", async () => {
    const f = fixture(
      (home) =>
        `if(process.env.HOME!==${JSON.stringify(home)})process.exit(9);console.log(${JSON.stringify(JSON.stringify(ready))});`,
    );
    expect(
      await probeBoat({
        environment: { HOME: "/unused-private-home", TURNLESS_BOAT_HOME: f.home, PATH: "" },
      }),
    ).toMatchObject({ available: true, home: f.home, binary: f.binary });
  });
  it("a signed-out CLI does not advertise remote work", async () => {
    const f = fixture(
      `console.log(${JSON.stringify(JSON.stringify({ account: { loginState: "none", status: "unknown" }, api: { healthy: true } }))})`,
    );
    const result = await probeBoat({ environment: f.environment });
    expect(result.available).toBe(false);
    expect(result.reason).toContain("not signed in to an active account");
  });
  it("a stale CLI that reads as signed out gets one retry that lets it update", async () => {
    const f = fixture(
      (home) =>
        `require("fs").appendFileSync(${JSON.stringify(home + "/calls")},process.argv.slice(2).join(" ")+"\\n");` +
        `console.log(process.argv.includes("--no-update")?${JSON.stringify(JSON.stringify({ account: { loginState: "none", status: "unknown" }, api: { healthy: true } }))}:${JSON.stringify(JSON.stringify(ready))})`,
    );
    expect(await probeBoat({ environment: f.environment })).toMatchObject({ available: true });
    expect(NodeFS.readFileSync(NodePath.join(f.home, "calls"), "utf8")).toBe(
      "status --json --no-update\nstatus --json\n",
    );
  });
  it("API outage gets a connection fix without losing the local team", async () => {
    const f = fixture(
      `console.log(${JSON.stringify(JSON.stringify({ ...ready, api: { healthy: false } }))})`,
    );
    const result = await probeBoat({ environment: f.environment });
    expect(result.available).toBe(false);
    expect(result.reason).toContain("Check your connection");
    expect(result.reason).toContain("locally");
  });
  it("nonzero failure hides CLI stderr and offers recovery", async () => {
    const f = fixture('console.error("private account output");process.exit(3)');
    const result = await probeBoat({ environment: f.environment });
    expect(result.available).toBe(false);
    expect(result.reason).toContain("ask for help again");
    expect(result.reason).not.toContain("private account output");
  });
  it("a hung probe has a deadline", async () => {
    const f = fixture("setInterval(()=>{},1000)");
    expect((await probeBoat({ environment: f.environment, timeout: 100 })).available).toBe(false);
  });
  it("filters only remote command variants in the actual tool schema", () => {
    const schema = Tool.getJsonSchema(TurnlessTool);
    const original = JSON.stringify(schema);
    const hidden = JSON.stringify(remoteCommandSchema(schema, false));
    expect(original).toContain("remote.run");
    expect(hidden).not.toContain("remote.run");
    expect(hidden).not.toContain("remote.get");
    expect(hidden).not.toContain("remote.cancel");
    expect(hidden).toContain("task.dispose");
    expect(hidden).toContain("history.search");
    expect(JSON.stringify(schema)).toBe(original);
    expect(remoteCommandSchema(schema, true)).toBe(schema);
  });
  it("hides the browser commands from a build without the agent browser", () => {
    const schema = Tool.getJsonSchema(TurnlessTool);
    expect(JSON.stringify(schema)).toContain("browser.open");
    const hidden = JSON.stringify(withoutCommands(schema, "browser."));
    for (const command of ["browser.open", "browser.close", "browser.list"])
      expect(hidden).not.toContain(command);
    expect(hidden).toContain("remote.run");
    expect(hidden).toContain("task.dispose");
  });
  it("unconfigured help explains setup instead of advertising commands", () => {
    const hidden = guideForBoat(guide, { available: false, reason: BOAT_SETUP });
    expect(hidden).not.toContain("remote.run");
    expect(hidden).not.toContain("Heavy jobs");
    expect(hidden).toContain("needs a connected remote account");
    expect(hidden).toContain("`notes.read`");
    const shown = guideForBoat(guide, { available: true, reason: "ready" });
    expect(shown).toContain("`remote.run`");
    expect(shown).toContain("`notes.read`");
    expect(shown).not.toContain("<!--");
  });
  it("shows the agent browser help only when the browser is bundled", () => {
    const hidden = guideForBoat(guide, { available: true, reason: "ready" });
    expect(hidden).not.toContain("browser.open");
    const shown = guideForBoat(guide, { available: true, reason: "ready" }, false, true);
    expect(shown).toContain("`browser.open`");
    expect(shown).not.toContain("<!--");
  });
  it("shows ActAs help only when custody is configured", () => {
    const fixtureGuide =
      "Before\n\n<!-- if:actas -->\nConfigured ActAs steps.\n<!-- endif:actas -->\n\nAfter\n";
    expect(guideForActAs(fixtureGuide, true)).toContain("Configured ActAs steps.");
    const hidden = guideForActAs(fixtureGuide, false);
    expect(hidden).toContain("needs a connected vault account");
    expect(hidden).not.toContain("Configured ActAs steps.");
    expect(hidden).toContain("After");
  });
  it("the help has one remote section marker and names no secrets tool or removed seat", () => {
    expect(guide.match(/<!-- if:remoteRun -->/g)).toHaveLength(1);
    expect(guide).not.toContain("example-vault");
    expect(guide).not.toContain("Example Owner");
  });
  it("ordinary project upload roots work and symlinks cannot escape", () => {
    const f = fixture();
    const data = NodePath.join(f.home, "data");
    const project = NodePath.join(f.home, "project");
    const outside = NodePath.join(f.home, "outside");
    for (const folder of [data, project, outside]) NodeFS.mkdirSync(folder);
    NodeFS.writeFileSync(
      NodePath.join(data, "board-view.json"),
      JSON.stringify({ projects: [{ database: NodePath.join(data, "boards/a.sqlite") }] }),
    );
    expect(remoteWorkspace(data, project, project, f.home)).toBe(project);
    expect(remoteWorkspace(data, f.home, f.home, f.home)).toBeUndefined();
    expect(remoteWorkspace(data, f.home, data, f.home)).toBeUndefined();
    NodeFS.mkdirSync(NodePath.join(f.home, ".ssh"));
    expect(remoteWorkspace(data, f.home, NodePath.join(f.home, ".ssh"), f.home)).toBeUndefined();
    NodeFS.symlinkSync(outside, NodePath.join(project, "escape"));
    expect(
      remoteWorkspace(data, project, NodePath.join(project, "escape"), f.home),
    ).toBeUndefined();
    expect(remoteWorkspace(data, project, "relative", f.home)).toBeUndefined();
  });
});
