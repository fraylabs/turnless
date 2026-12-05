import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/unstable/ai";

import { DESKTOP_REF } from "../../../agentDesktop/agentDesktop.ts";
import { ServerConfig } from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const deps = [McpInvocationContext.McpInvocationContext, ServerConfig];
const strict = { parseOptions: { onExcessProperty: "error" } } as const;
const bundleId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9.-]{1,200}$/));
const where =
  "Turnless, Mail, Messages, Keychain Access, password managers and System Settings never show or can be acted on. Google Chrome is used only in agent profile windows that are already open (other profiles and Chrome apps are hidden); desktop_act refuses controls named for opening a new window or tab and reports new_window_opened if a step opened a new window; a link that opens a new tab in the same window is not detected, so use links in the current tab only. Desktop tools read the Mac's accessibility tree in the background: they never launch, activate, focus or close an app, take screenshots, read the clipboard or move the mouse.";

const SnapshotNode = Schema.Struct({
  ref: Schema.optionalKey(Schema.String),
  role: Schema.String,
  name: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  states: Schema.optionalKey(Schema.Array(Schema.String)),
  availableActions: Schema.optionalKey(Schema.Array(Schema.String)),
  children: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  truncated: Schema.optionalKey(Schema.Boolean),
});

export const DesktopAppsTool = Tool.make("desktop_apps", {
  description: `List the Mac apps you may use that are running, by bundle ID, with their windows. ${where}`,
  parameters: Schema.Struct({}).annotate(strict),
  success: Schema.Struct({
    apps: Schema.Array(
      Schema.Struct({
        bundleId: Schema.String,
        name: Schema.String,
        windows: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
      }),
    ),
  }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Readonly, true);

export const DesktopReadTool = Tool.make("desktop_read", {
  description: `Read one app's accessibility tree (app is a bundle ID from desktop_apps; window is one of its window IDs, or the app's main window; Chrome needs its agent profile window ID). For Slack, an explicit window ID can also be tried when it is off screen; macOS or Slack may not expose it. Nodes carry role, name, value and states; actionable ones carry a ref for desktop_act. availableActions are the backend's generic capabilities, not raw AX action names. Secure text fields never show a value. The tree is capped at 1500 nodes and 300 characters per text; large Slack reads also have a size limit and prioritize navigation rows and text fields. truncated indicates omitted nodes. Each read replaces your refs from the last one. The tree is returned to the calling model and may persist in its transcript. ${where}`,
  parameters: Schema.Struct({ app: bundleId, window: Schema.optionalKey(Schema.String) }).annotate(
    strict,
  ),
  success: Schema.Struct({
    app: Schema.String,
    window: Schema.Struct({ id: Schema.String, title: Schema.String }),
    refs: Schema.Number,
    truncated: Schema.Boolean,
    tree: Schema.optionalKey(SnapshotNode),
  }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Readonly, true);

export const DesktopActTool = Tool.make("desktop_act", {
  description: `Act on a ref from your latest desktop_read: click, set-value (value, not starting with '-'; never a secure field), select (value: the option's name), toggle, scroll (direction, amount 1 to 20) or wait (until the element exists, timeoutMs up to 30000). Click may return successful backend steps and whether their effects were verified; selection alone does not prove a conversation opened. On an off-screen Slack window only set-value on a text field is attempted. set-value replaces the field's whole value and never presses Return. ${where}`,
  parameters: Schema.Struct({
    ref: Schema.String.check(Schema.isPattern(DESKTOP_REF)),
    action: Schema.Literals(["click", "set-value", "select", "toggle", "scroll", "wait"]),
    value: Schema.optionalKey(Schema.String),
    direction: Schema.optionalKey(Schema.Literals(["up", "down", "left", "right"])),
    amount: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
    timeoutMs: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 30_000 })),
    ),
  }).annotate(strict),
  success: Schema.Struct({ ref: Schema.String, action: Schema.String, done: Schema.Boolean, steps: Schema.optionalKey(Schema.Array(Schema.Struct({ label: Schema.String, verified: Schema.optionalKey(Schema.Boolean) }))) }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

export const AgentDesktopTools = [DesktopAppsTool, DesktopReadTool, DesktopActTool] as const;
export const AgentDesktopToolkit = Toolkit.make(...AgentDesktopTools);
