import * as Schema from "effect/Schema";
import { ProviderInstanceId } from "./providerInstance.ts";

const Text = Schema.String;
const Agent = Schema.Struct({
  id: Text,
  name: Text,
  team: Text,
  role: Schema.Literals(["owner", "worker", "service"]),
  reportsTo: Schema.NullOr(Text),
  purpose: Text,
  brief: Text,
  notes: Schema.optionalKey(Text),
});
export const CompanyPackManifest = Schema.Struct({
  format: Schema.Literal("turnless.company-pack"),
  formatVersion: Schema.Literal(1),
  id: Text,
  version: Text,
  name: Text,
  description: Text,
  company: Schema.Struct({
    name: Text,
    basics: Schema.optionalKey(Text),
    decisions: Schema.Array(Schema.Struct({ id: Text, text: Text })),
  }),
  teams: Schema.Array(Schema.Struct({ id: Text, name: Text, folder: Text })),
  agents: Schema.Array(Agent),
  skills: Schema.Array(Schema.Struct({ id: Text, path: Text, agents: Schema.Array(Text) })),
  documents: Schema.optionalKey(Schema.Array(Text)),
  setup: Schema.Array(Schema.Struct({ id: Text, title: Text, description: Text })),
  integrations: Schema.Array(
    Schema.Struct({
      id: Text,
      name: Text,
      description: Text,
      required: Schema.Boolean,
      url: Schema.optionalKey(Text),
    }),
  ),
});
export type CompanyPackManifest = typeof CompanyPackManifest.Type;
export const CompanyPackPreviewInput = Schema.Struct({
  source: Text,
  expectedId: Schema.optionalKey(Text),
  expectedVersion: Schema.optionalKey(Text),
});
export type CompanyPackPreviewInput = typeof CompanyPackPreviewInput.Type;
export const CompanyPackPreview = Schema.Struct({
  stageId: Text,
  digest: Text,
  manifest: CompanyPackManifest,
});
export type CompanyPackPreview = typeof CompanyPackPreview.Type;
export const CompanyPackInstallInput = Schema.Struct({
  stageId: Text,
  digest: Text,
  operationId: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9-]{1,80}$/)),
  companyName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  workFolder: Text,
  companyFolder: Schema.optionalKey(Text),
  instanceId: ProviderInstanceId,
  model: Text,
});
export type CompanyPackInstallInput = typeof CompanyPackInstallInput.Type;
export const CompanyPackInstallation = Schema.Struct({
  operationId: Text,
  companyId: Text,
  companyName: Text,
  packId: Text,
  version: Text,
  leadThreadId: Text,
  agents: Schema.Array(Schema.Struct({ id: Text, threadId: Text, projectId: Text })),
  checklist: Schema.Array(
    Schema.Struct({
      id: Text,
      title: Text,
      description: Text,
      required: Schema.Boolean,
      url: Schema.optionalKey(Text),
      checked: Schema.Boolean,
    }),
  ),
});
export type CompanyPackInstallation = typeof CompanyPackInstallation.Type;
export const CompanyPackChecklistInput = Schema.Struct({
  operationId: Text,
  itemId: Schema.optionalKey(Text),
  checked: Schema.optionalKey(Schema.Boolean),
});
export type CompanyPackChecklistInput = typeof CompanyPackChecklistInput.Type;
export class CompanyPackError extends Schema.TaggedErrorClass<CompanyPackError>()(
  "CompanyPackError",
  { message: Schema.String },
) {}

export const PackCatalogueItem = Schema.Struct({
  slug: Text,
  name: Text,
  summary: Text,
  free: Schema.Boolean,
  bundled: Schema.NullOr(Text),
  status: Schema.Literals(["available", "pending", "unavailable"]),
  price: Schema.NullOr(Schema.Struct({ amount: Schema.Number, currency: Text, display: Text })),
  version: Schema.NullOr(Text),
  sha256: Schema.NullOr(Text),
  size: Schema.NullOr(Schema.Number),
  freeUrl: Schema.NullOr(Text),
});
export type PackCatalogueItem = typeof PackCatalogueItem.Type;
export const PackAccountRequest = Schema.Union([
  Schema.Struct({ action: Schema.Literals(["state", "refresh", "signOut"]) }),
  Schema.Struct({ action: Schema.Literal("sendCode"), email: Text }),
  Schema.Struct({ action: Schema.Literal("verifyCode"), email: Text, code: Text }),
  Schema.Struct({ action: Schema.Literals(["buy", "download"]), slug: Text }),
]);
export type PackAccountRequest = typeof PackAccountRequest.Type;
export const PackAccountResponse = Schema.Struct({
  signedIn: Schema.Boolean,
  email: Schema.NullOr(Text),
  owned: Schema.Array(Text),
  allUntil: Schema.NullOr(Text),
  packs: Schema.Array(PackCatalogueItem),
  catalogueError: Schema.NullOr(Text),
  preview: Schema.Boolean,
  download: Schema.optionalKey(Schema.Struct({ source: Text, slug: Text, version: Text })),
});
export type PackAccountResponse = typeof PackAccountResponse.Type;
