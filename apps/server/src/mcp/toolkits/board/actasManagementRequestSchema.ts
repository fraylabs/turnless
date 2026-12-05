import * as Schema from "effect/Schema";

export const ActAsIdentitySendingBodySchema = Schema.Struct({
  canSend: Schema.Boolean,
}).annotate({ parseOptions: { onExcessProperty: "error" } });

// ownerId is required by every route except identities `accounts`, which takes only `status`; the route check enforces each shape.
export const ActAsManagementQuerySchema = Schema.Struct({
  ownerId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  productId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  status: Schema.optionalKey(Schema.Literals(["active", "pending", "closed", "detected"])),
  table: Schema.optionalKey(Schema.String),
  offset: Schema.optionalKey(Schema.Number),
}).annotate({ parseOptions: { onExcessProperty: "error" } });

export const ActAsManagementRequestSchema = Schema.Struct({
  command: Schema.Literal("actas.management.request"),
  resource: Schema.Literals(["identities", "clients", "domains", "handoffs", "vault-grants", "vault-entries", "agent-access"]),
  method: Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  id: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{1,253}$/))),
  action: Schema.optionalKey(Schema.Literals(["email", "verify", "sending", "revoke", "accounts", "policy", "comparison", "bindings", "inventory", "roster", "credentials", "resources"])),
  resourceId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,160}$/))),
  query: Schema.optionalKey(ActAsManagementQuerySchema),
  body: Schema.optionalKey(Schema.Unknown),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
