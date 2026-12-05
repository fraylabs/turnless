import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { AgentPermissionsSection } from "./AgentPermissionsSection";

describe("AgentPermissionsSection", () => {
  it("renders the four read-only permission rows from the safe projection", () => {
    const markup = renderToStaticMarkup(
      <AgentPermissionsSection
        input={{
          administrator: false,
          teamFolder: "/home/boat/work/demo-team",
          writeExceptions: ["/home/boat/Downloads"],
          secretGrants: ["ActAs: Resend", "Vault read: /acme-agents/github/"],
          tools: ["Board", "computer use", "preview", "remote.run"],
        }}
      />,
    );
    expect(markup).toContain('aria-label="Permissions"');
    expect(markup).toContain("Role");
    expect(markup).toContain("Works on tasks; can&#x27;t change the roster.");
    expect(markup).toContain("Writes inside ~/work/demo-team. Also: ~/Downloads.");
    expect(markup).toContain("ActAs: Resend, Vault read: /acme-agents/github/");
    expect(markup).toContain("Board, computer use, preview, remote.run");
    expect(markup).not.toMatch(/token|secret value/i);
  });
});
