import { describe, expect, it } from "vite-plus/test";
import { describeAgentPermissions } from "./AgentPermissions";

describe("describeAgentPermissions", () => {
  it("shows the role, home-relative write boundary and exceptions", () => {
    expect(
      describeAgentPermissions({
        administrator: true,
        teamFolder: "/Users/alex/work/company/team",
        writeExceptions: ["/Users/alex/Downloads", "/Users/alex/.npm"],
        secretGrants: [],
        tools: ["Board", "Messages"],
      }),
    ).toEqual({
      role: "Can change this team's roster and settings.",
      writeAccess: "Writes inside ~/work/company/team. Also: ~/Downloads, ~/.npm.",
      secretsAndConnections: "No secrets or connections granted.",
      tools: "Board, Messages",
    });
  });

  it("does not invent grant or tool state when the install does not expose it", () => {
    expect(
      describeAgentPermissions({
        administrator: false,
        teamFolder: null,
        writeExceptions: [],
      }),
    ).toEqual({
      role: "Works on tasks; can't change the roster.",
      writeAccess: "Write boundary details aren't available in this view.",
      secretsAndConnections: "Grant details aren't available in this view.",
      tools: "Tool details aren't available in this view.",
    });
  });

  it("lists grant names only and handles empty states", () => {
    expect(
      describeAgentPermissions({
        administrator: false,
        teamFolder: "/home/agent/team",
        writeExceptions: [],
        secretGrants: ["GitHub (acme-agents)", "ActAs: Resend"],
        tools: [],
      }),
    ).toMatchObject({
      writeAccess: "Writes inside ~/team.",
      secretsAndConnections: "GitHub (acme-agents), ActAs: Resend",
      tools: "Only messaging and reading the Board.",
    });
  });
});
