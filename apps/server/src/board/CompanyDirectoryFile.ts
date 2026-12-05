// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Private local company directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

const Team = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  folder: Schema.String,
  projectIds: Schema.Array(Schema.String),
  threadIds: Schema.Array(Schema.String),
});
const Company = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  database: Schema.String,
  basicsRoot: Schema.String,
  // Early company directories may have stored `null` before roots were derived.
  folder: Schema.optionalKey(Schema.NullOr(Schema.String)),
  projectIds: Schema.Array(Schema.String),
  newChats: Schema.optionalKey(Schema.Unknown),
  teams: Schema.Array(Team),
});
export const CompanyDirectorySchema = Schema.Struct({
  version: Schema.Literal(1),
  companies: Schema.Array(Company),
});
export type CompanyRecord = typeof Company.Type;
type StoredCompanyDirectory = typeof CompanyDirectorySchema.Type;
export const companyDirectoryFile = (root: string) => NodePath.join(root, "companies.json");

export const companyDirectoryUnreadable = "Could not read companies.json.";

export function readCompanyStorage<A>(
  filename: string,
  schema: Schema.Codec<A>,
  ifMissing?: () => A,
): A {
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.lstatSync(filename);
  } catch (error) {
    if (ifMissing && (error as NodeJS.ErrnoException).code === "ENOENT") return ifMissing();
    throw error;
  }
  if (!stat.isFile() || NodeFS.realpathSync(filename) !== NodePath.resolve(filename))
    throw Error("Company storage is redirected");
  return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(
    NodeFS.readFileSync(filename, "utf8"),
  );
}

/** Only an absent directory file has the legacy single-company meaning. */
export function storedCompanies(root: string): StoredCompanyDirectory {
  try {
    return readCompanyStorage(companyDirectoryFile(root), CompanyDirectorySchema, () => ({
      version: 1,
      companies: [],
    }));
  } catch {
    throw new Error(companyDirectoryUnreadable);
  }
}
