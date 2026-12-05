export type AgentPermissionsInput = {
  readonly administrator: boolean;
  readonly teamFolder: string | null;
  readonly writeExceptions: ReadonlyArray<string>;
  /** Undefined means the install does not expose these details to the human view. */
  readonly secretGrants?: ReadonlyArray<string>;
  readonly tools?: ReadonlyArray<string>;
};

const homePath = (path: string) => {
  const match = path.match(/^(\/Users\/[^/]+|\/home\/[^/]+)(\/.*)?$/);
  return match ? `~${match[2] ?? ""}` : path;
};

export function describeAgentPermissions(input: AgentPermissionsInput) {
  const role = input.administrator
    ? "Can change this team's roster and settings."
    : "Works on tasks; can't change the roster.";
  const folder = input.teamFolder ? homePath(input.teamFolder) : null;
  const exceptions = input.writeExceptions.map(homePath);
  const writeAccess = folder
    ? `Writes inside ${folder}${exceptions.length ? `. Also: ${exceptions.join(", ")}.` : "."}`
    : "Write boundary details aren't available in this view.";
  const secretsAndConnections = input.secretGrants
    ? input.secretGrants.length
      ? input.secretGrants.join(", ")
      : "No secrets or connections granted."
    : "Grant details aren't available in this view.";
  const tools = input.tools
    ? input.tools.length
      ? input.tools.join(", ")
      : "Only messaging and reading the Board."
    : "Tool details aren't available in this view.";
  return { role, writeAccess, secretsAndConnections, tools };
}
