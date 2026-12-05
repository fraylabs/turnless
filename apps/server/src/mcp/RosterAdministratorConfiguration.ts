import { TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
/** Deployment configuration only; this schema grants no authority by itself. */
export const RosterAdministratorsConfig = Schema.Struct({
  version: Schema.Literal(1),
  administrators: Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(64)),
});
