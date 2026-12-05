import * as Schema from "effect/Schema";

const Dependency = Schema.Struct({ specifier: Schema.String, version: Schema.String });
const Dependencies = Schema.Record(Schema.String, Dependency);
const Metadata = Schema.Record(Schema.String, Schema.Unknown);
const decodeMetadata = Schema.decodeUnknownSync(Metadata);
export const TurnlessLockfile = Schema.Struct({
  lockfileVersion: Schema.String,
  settings: Metadata,
  importers: Schema.Record(
    Schema.String,
    Schema.Struct({
      dependencies: Schema.optional(Dependencies),
      devDependencies: Schema.optional(Dependencies),
      optionalDependencies: Schema.optional(Dependencies),
    }),
  ),
  packages: Schema.Record(Schema.String, Metadata),
  snapshots: Schema.Record(Schema.String, Metadata),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  patchedDependencies: Schema.optional(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Metadata])),
  ),
});
type Lockfile = typeof TurnlessLockfile.Type;

export function turnlessStageLock(
  source: Lockfile,
  board: Lockfile,
  manifest: { dependencies: Record<string, unknown>; devDependencies: Record<string, unknown> },
  overrides: Record<string, string>,
  patches: Record<string, unknown>,
) {
  const fileVersion = "file:turnless/vendor/board.tgz";
  const boardSourceKey = "@turnless/board-engine@file:vendor/board.tgz";
  const boardSource = board.packages[boardSourceKey];
  if (!boardSource || !board.snapshots[boardSourceKey])
    throw Error("Pinned Board lock entry missing");
  const records = (names: Record<string, unknown>) =>
    Object.fromEntries(
      Object.keys(names)
        .sort()
        .map((name) => {
          if (name === "@turnless/board-engine")
            return [name, { specifier: fileVersion, version: fileVersion }];
          const entry = ["apps/desktop", "apps/server", "."]
            .map((importer) => source.importers[importer])
            .map((importer) => importer?.dependencies?.[name] ?? importer?.devDependencies?.[name])
            .find(Boolean);
          const reference = entry?.version ?? String(names[name]);
          const version = reference.split("(")[0];
          if (
            !version ||
            !/^\d+\.\d+\.\d+(?:[-+].+)?$/.test(version) ||
            !source.packages[`${name}@${version}`] ||
            !source.snapshots[`${name}@${reference}`]
          ) {
            throw Error(`No exact source-lock dependency for ${name}`);
          }
          return [name, { specifier: overrides[name] ?? version, version: reference }];
        }),
    );
  const dependencies = records(manifest.dependencies);
  const devDependencies = records(manifest.devDependencies);
  const boardResolution = decodeMetadata(boardSource.resolution);
  const lock: Lockfile = {
    lockfileVersion: source.lockfileVersion,
    settings: source.settings,
    importers: { ".": { dependencies, devDependencies } },
    packages: {
      ...source.packages,
      [`@turnless/board-engine@${fileVersion}`]: {
        ...boardSource,
        resolution: { ...boardResolution, tarball: fileVersion },
      },
    },
    snapshots: { ...source.snapshots, [`@turnless/board-engine@${fileVersion}`]: {} },
    overrides,
    patchedDependencies: Object.fromEntries(
      Object.keys(patches).map((name) => {
        const patch = source.patchedDependencies?.[name];
        if (!patch) throw Error(`Missing locked patch ${name}`);
        return [name, patch];
      }),
    ),
  };
  return {
    lock,
    dependencies: Object.fromEntries(
      Object.entries(dependencies).map(([name, entry]) => [name, entry.specifier]),
    ),
    devDependencies: Object.fromEntries(
      Object.entries(devDependencies).map(([name, entry]) => [name, entry.specifier]),
    ),
  };
}
