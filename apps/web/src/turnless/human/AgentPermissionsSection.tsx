import { describeAgentPermissions, type AgentPermissionsInput } from "./AgentPermissions";

/** The read-only access summary shared by each agent's settings dialog. */
export function AgentPermissionsSection({ input }: { readonly input: AgentPermissionsInput }) {
  const permissions = describeAgentPermissions(input);
  return (
    <section aria-label="Permissions" className="grid gap-2 border-b pb-3 text-sm">
      <h3 className="font-medium">Permissions</h3>
      <dl className="grid gap-2">
        <div className="grid grid-cols-[7rem_1fr] gap-2">
          <dt className="text-muted-foreground">Role</dt>
          <dd>{permissions.role}</dd>
        </div>
        <div className="grid grid-cols-[7rem_1fr] gap-2">
          <dt className="text-muted-foreground">Write access</dt>
          <dd>{permissions.writeAccess}</dd>
        </div>
        <div className="grid grid-cols-[7rem_1fr] gap-2">
          <dt className="text-muted-foreground">Secrets and connections</dt>
          <dd>{permissions.secretsAndConnections}</dd>
        </div>
        <div className="grid grid-cols-[7rem_1fr] gap-2">
          <dt className="text-muted-foreground">Tools</dt>
          <dd>{permissions.tools}</dd>
        </div>
      </dl>
    </section>
  );
}
