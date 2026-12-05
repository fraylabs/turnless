// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// On Boat: xvfb-run -a node apps/server/scripts/agent-browser-boat-upload-shadow.mjs /path/to/chromium
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { AgentBrowserManager } from "../src/agentBrowser/AgentBrowserManager.ts";
import { stageBrowserUploadPaths } from "../src/mcp/toolkits/board/browserUploadPaths.ts";

const executable = process.argv[2];
const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "upload-fixture-"));
const projectRoot = NodePath.join(scratch, "project");
await NodeFSP.mkdir(projectRoot);
const filename = "fixture.txt";
const payload = "synthetic fixture upload";
await NodeFSP.writeFile(NodePath.join(projectRoot, filename), payload);
const receipts = new Set();
const decoys = new Set();
const positioned = new Set();
const shapes = (
  process.env.UPLOAD_FIXTURE_SHAPES ??
  "hidden,created,shadow,closed-shadow,shadow-direct,wrapping-label,button-icon,shadow-label-icon,menu-icon,option-icon,contained-icon,scroll-shadow-direct,scroll-shadow-label-icon"
).split(",");
const server = NodeHttp.createServer((request, response) => {
  const shape = request.url?.slice(1);
  if (shape?.startsWith("positioned/") && request.method === "POST") {
    positioned.add(shape.slice("positioned/".length));
    response.end();
    return;
  }
  if (shape?.startsWith("decoy/") && request.method === "POST") {
    decoys.add(shape.slice("decoy/".length));
    response.end();
    return;
  }
  if (shape?.startsWith("receipt/") && request.method === "POST") {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      if (body === payload) receipts.add(shape.slice("receipt/".length));
      response.end();
    });
    return;
  }
  if (!shapes.includes(shape)) {
    response.writeHead(404).end();
    return;
  }
  response.setHeader("content-type", "text/html");
  response.end(`<!doctype html><style>html {overflow-anchor: none} body {margin: 0} #host {display: flow-root}</style><div id="host"></div>
    <script>
    const shape = ${JSON.stringify(shape)};
    const kind = shape.replace(/^scroll-/, "");
    const scrolled = kind !== shape;
    const host = document.querySelector("#host");
    if (scrolled) {
      const spacer = document.createElement("div");
      spacer.style.height = "3000px";
      host.before(spacer);
      const footer = document.createElement("div");
      footer.style.height = "2000px";
      host.after(footer);
    }
    const root = kind.includes("shadow") ? host.attachShadow({mode: shape === "closed-shadow" ? "closed" : "open"}) : host;
    const makeInput = () => {
      const input = document.createElement("input");
      input.type = "file";
      input.hidden = kind !== "shadow-direct";
      input.style.margin = "20px";
      input.addEventListener("change", async (event) => {
        const [file] = input.files;
        if ((!scrolled || scrollY === 3000) && event.isTrusted && input.files.length === 1 && file.name === ${JSON.stringify(filename)}) {
          await fetch("/receipt/" + shape, {method: "POST", body: await file.text()});
        }
      });
      root.append(input);
      return input;
    };
    const decoy = document.createElement("input");
    decoy.type = "file";
    decoy.hidden = true;
    decoy.addEventListener("change", () => { void fetch("/decoy/" + shape, {method:"POST"}); });
    root.append(decoy);
    let input = shape === "created" ? null : makeInput();
    if (["wrapping-label","shadow-label-icon"].includes(kind)) {
      const label = document.createElement("label");
      const icon = document.createElement("span");
      icon.style = "display:inline-block;margin:20px;width:180px;height:40px";
      icon.attachShadow({mode:"open"}).innerHTML = "<span style='display:block;width:100%;height:100%'>Choose file</span>";
      root.append(label);
      label.append(input, icon);
    } else if (kind !== "shadow-direct") {
      const chooserRole = shape === "menu-icon" ? "menuitem" : shape === "option-icon" ? "option" : null;
      const button = document.createElement(chooserRole ? "div" : "button");
      if (chooserRole) button.setAttribute("role", chooserRole);
      else button.type = "button";
      button.style = "margin: 20px; width: 180px; height: 40px";
      if (["button-icon", "menu-icon", "option-icon", "contained-icon"].includes(shape)) {
        const icon = document.createElement("span");
        icon.style = "display:block;width:100%;height:100%";
        icon.attachShadow({mode:"open"}).innerHTML = "<span style='display:block;width:100%;height:100%;cursor:default'>Choose file</span>";
        button.style.padding = "0";
        button.append(icon);
      } else button.textContent = "Choose file";
      if (shape === "contained-icon") button.append(input);
      else button.addEventListener("click", () => { (input ??= makeInput()).click(); });
      root.append(button);
    }
    if (scrolled) {
      addEventListener("load", () => {
        scrollTo(0, 3000);
        if (scrollY === 3000 && host.getBoundingClientRect().top === 0) {
          void fetch("/positioned/" + shape, {method: "POST"});
        }
      }, {once: true});
    }
    </script>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const allow = [`^${origin.replaceAll(".", "\\.")}([/?#]|$)`];
const manager = new AgentBrowserManager({ stateDir: NodePath.join(scratch, "state"), executable });
let passed = 0;
try {
  for (const shape of shapes) {
    const target = { seat: "fixture-seat", site: shape };
    let stage = "open";
    try {
      await manager.open("fixture", {
        ...target,
        title: "Upload fixture",
        url: `${origin}/${shape}`,
        allow,
      });
      if (shape.startsWith("scroll-")) {
        stage = "scroll";
        for (let i = 0; i < 40 && !positioned.has(shape); i++)
          await new Promise((resolve) => setTimeout(resolve, 50));
        NodeAssert.ok(
          positioned.has(shape),
          "fixture control should be visible at the scrolled position",
        );
      }
      stage = "screenshot";
      await manager.page("fixture", "screenshot", target);
      const { tabId } = await manager.page("fixture", "where", target);
      stage = "snapshot";
      const source = await stageBrowserUploadPaths({
        paths: [filename],
        projectRoot,
        threadId: target.seat,
        journal: manager.uploadJournal,
      });
      const operationId = crypto.randomUUID();
      await manager.retainUpload("fixture", tabId, { ...source, selectionId: operationId });
      stage = "upload";
      const result = await manager.page("fixture", "upload", {
        ...target,
        x: 45,
        y: 30,
        files: source.paths,
        names: source.names,
        operationId,
        tabId,
      });
      NodeAssert.deepEqual(result.names, [filename], "upload should report the selected file");
      NodeAssert.equal(result.count, 1, "upload should report one selection");
      stage = "receipt";
      for (let i = 0; i < 40 && !receipts.has(shape); i++)
        await new Promise((resolve) => setTimeout(resolve, 50));
      NodeAssert.ok(
        receipts.has(shape),
        "local page should receive the exact fixture bytes on trusted change",
      );
      NodeAssert.ok(!decoys.has(shape), "the unrelated file input must remain unselected");
      console.log(`PASS ${shape}: upload and exact file receipt`);
      passed++;
    } catch (error) {
      const safeCode =
        typeof error.code === "string" && /^[a-z_]+$/.test(error.code)
          ? error.code
          : "fixture_error";
      console.log(
        `FAIL ${shape}: expected upload and exact file receipt, ${stage} returned ${safeCode}`,
      );
    }
  }
} finally {
  console.log(`Upload fixture: ${passed} passed, ${shapes.length - passed} failed`);
  await manager.shutdown();
  await new Promise((resolve) => server.close(resolve));
  await NodeFSP.rm(scratch, { recursive: true, force: true });
}
process.exitCode = passed === shapes.length ? 0 : 1;
