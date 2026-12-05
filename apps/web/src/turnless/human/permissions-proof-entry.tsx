import { runtimeModeLabels } from "@t3tools/shared/runtimeModeLabels";
import { createRoot } from "react-dom/client";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../../components/ui/dialog";
import "../../index.css";
import { AgentPermissionsSection } from "./AgentPermissionsSection";

const fixtures = {
  granted: {
    name: "Granted agent",
    input: {
      administrator: false,
      teamFolder: "/home/boat/work/demo-team",
      writeExceptions: ["/home/boat/Downloads"],
      secretGrants: [
        "ActAs: Resend",
        "Vault read: /engineering/github/",
        "Vault write: /turnless/",
      ],
      tools: ["Board", "computer use", "preview", "remote.run"],
    },
  },
  bare: {
    name: "Bare agent",
    input: {
      administrator: false,
      teamFolder: "/home/boat/work/demo-team",
      writeExceptions: [],
      secretGrants: [],
      tools: ["Board", "computer use"],
    },
  },
} as const;

const selected = new URLSearchParams(window.location.search).get("agent") === "bare"
  ? fixtures.bare
  : fixtures.granted;

createRoot(document.getElementById("root")!).render(
  <main className="min-h-screen bg-background p-12 text-foreground">
    <Dialog open>
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{selected.name}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-3 px-6 pb-6">
          <AgentPermissionsSection input={selected.input} />
          <label className="grid gap-2 text-sm font-medium">
            Access
            <select aria-label="Access" defaultValue="auto">
              <option value="approval-required">{runtimeModeLabels["approval-required"]}</option>
              <option value="auto-accept-edits">{runtimeModeLabels["auto-accept-edits"]}</option>
              <option value="auto">{runtimeModeLabels["auto"]}</option>
              <option value="full-access">{runtimeModeLabels["full-access"]}</option>
            </select>
          </label>
          <p className="text-xs text-muted-foreground">
            Choose how this agent asks for permission while it works.
          </p>
        </div>
      </DialogPopup>
    </Dialog>
  </main>,
);
