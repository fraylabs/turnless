# Supplemental license coverage

The exact installed dependency inventory is `npm-inventory.json`. Each entry records the package version, the package.json hash, declared license and copied notice files. `supplemental-inventory.json` links packages that omit standalone notices to the additional texts described below. No installed production package is left without a package-local license section or an explicitly identified supplement.

- **fff 0.9.4 / msgpackr-extract 3.0.4:** retain the project license retrieved from the matching upstream version tag, including platform binary packages.
- **keyring 1.3.0:** platform packages share the full MIT text supplied by their exact-version parent package.
- **OpenCode SDK 1.15.13:** retains the full license from its exact upstream version tag.
- **Pierre theming 0.0.2 / ffi-rs 1.3.2:** metadata declares Apache-2.0 / MIT. The retained upstream project license texts supplement omitted package-local files. Their earlier retrieval used upstream main/master; it is not represented as exact-version provenance.
- **extract-zip 1.0.5:** the exact npm git revision `b83e459fd04c53b0a1c8438a6792df8f64be47fc` declares BSD-2-Clause in package.json and README but has no license file. Those exact records and full standard BSD-2-Clause terms are preserved.
- **type-fest 2.19.0:** both full MIT and CC0 texts from the exact upstream tag are preserved.
- **lazy-val 1.0.5:** npm identifies git revision `b69ad4119f1b19bdab13c61ee2fcc88d46b89071`. That exact source and the npm archive contain no standalone license file. The exact source package.json declares MIT and author Vladimir Krivosheev. Its package.json and readme are preserved in `metadata/`, with the full standard MIT terms in `standard/MIT.txt`. The standard text is labelled as such; no missing upstream copyright notice or year is invented.
- **kubernetes-types 1.30.0:** npm identifies git revision `a46eb94629404af98a6758cd843b31816237d7d0`. Neither the exact source nor package archive provides LICENSE or NOTICE. Its package.json declares Apache-2.0 and author Lyra Naeseth. The exact metadata and README are preserved in `metadata/`, alongside the full Apache License 2.0 in `standard/Apache-2.0.txt`. This preserves the supplied attribution and declared terms, rather than claiming a nonexistent package-local notice was recovered.

`metadata-provenance.json` records URLs and digests for those supplemental records. Standard license texts are not new package-specific grants; the license declarations originate in the exact publisher metadata.

## Native resource monitor

`rust-inventory.json` covers all 36 registry packages in the locked Cargo graph. Every crate archive was checked against Cargo.lock's checksum before reading its license files. Previously missing objc2/dispatch-family licenses are recovered from the exact repository revisions embedded in those checked crate archives. Files in `rust/` preserve the original text and URLs/digests.

The two winapi architecture support crates supply only MIT/Apache-2.0 metadata; their parent winapi project's original MIT/Apache texts are retained in the inventory. They are Windows-only and are not linked into the macOS preview. Installed optional npm platform variants are likewise listed for transparency, not claimed to be included in every app.

## Provider SDK and Electron

The current inventory retains Claude Agent SDK **0.3.260** and Electron **43.8.6** notices from the installed locked packages. The SDK's provider terms are not MIT. Electron's complete Chromium notice is retained from the exact packaged runtime during the build.
