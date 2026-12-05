# Credential-file reads after telemetry removal

Source inspection, 1 October 2026. This inventory covers first-party application,
package, build-script and Turnless module source. It does not inspect real user
credentials or certify third-party SDK/CLI internals. Provider executables still
handle their own authentication normally.

Telemetry no longer reads `~/.codex/auth.json` or `~/.claude.json`, parses provider
identities, or derives its identifier from a provider account. It reads or creates
only the configured installation anonymous-ID file. The regression test records
all text/binary file reads during identity lookup and permits only that file.

## Remaining reads outside provider login

| Path or store                                                 | Reader and purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Boundary                                                                                                                                                                                                     |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Turnless/T3 server secret files, `<secretsDir>/<name>.bin`    | [ServerSecretStore](../apps/server/src/auth/ServerSecretStore.ts) reads these through `get`/`getOrCreate`. Consumers include configured sensitive provider environment variables, cloud/relay credentials, and the cloud CLI OAuth token.                                                                                                                                                                                                                                              | These are app-owned stored secrets, including API keys explicitly supplied in provider settings; they are not discovered Codex/Claude authentication files. The directory is 0700 and stored files are 0600. |
| Desktop `secrets/desktop-storage.key` and `clerk-tokens.json` | [LocalSecretStorage](../apps/desktop/src/turnless/qol/LocalSecretStorage.ts) reads an app encryption key and stored Clerk tokens.                                                                                                                                                                                                                                                                                                                                                      | The local-key path checks owner, private mode and regular-file status, with `O_NOFOLLOW`; these are desktop/cloud credentials, not Claude/Codex credentials.                                                 |
| Saved environment registry and connection catalog             | [DesktopSavedEnvironments](../apps/desktop/src/settings/DesktopSavedEnvironments.ts) reads/decrypts saved environment secrets; [DesktopConnectionCatalogStore](../apps/desktop/src/app/DesktopConnectionCatalogStore.ts) reads the catalog and migrates saved bearer credentials.                                                                                                                                                                                                      | Credentials authorize a connection to a Turnless/T3 environment. They are not provider account logins.                                                                                                       |
| Browser cookie databases/files and cookie encryption key      | [ChromiumCookies](../apps/desktop/src/preview/BrowserImport/ChromiumCookies.ts), [FirefoxCookies](../apps/desktop/src/preview/BrowserImport/FirefoxCookies.ts), and [SafariCookies](../apps/desktop/src/preview/BrowserImport/SafariCookies.ts) read browser cookies for the browser-import feature. [ChromiumKeys](../apps/desktop/src/preview/BrowserImport/ChromiumKeys.ts) reads the browser's macOS Keychain key, Linux secret-service key, or Windows `Local State` wrapped key. | Cookies can be authentication credentials. This is a separate browser-import operation, not provider login or telemetry. It remains in source and is not removed by this change.                             |

## Configuration reads and metadata checks

- [ClaudeSkills](../apps/server/src/provider/Drivers/ClaudeSkills.ts) reads Claude
  `settings.json`, project settings and managed settings to extract skill
  overrides. A user may place sensitive environment values in such settings;
  the reader consumes the file even though it extracts only skill configuration.
  It does not read `.claude.json`, `.credentials.json` or Claude's Keychain entry.
- [CursorProvider](../apps/server/src/provider/Layers/CursorProvider.ts) reads
  `~/.cursor/cli-config.json` to identify the CLI channel. Whether a particular
  Cursor version also stores credentials in that file is not established here.
- [CodexHomeLayout](../apps/server/src/provider/Drivers/CodexHomeLayout.ts)
  examines `auth.json` file metadata to reject symlinks and excludes it from
  shared-home entries. It does not read/copy its content. Claude shadow-home
  preparation similarly excludes credential sharing and checks identity using
  the CLI's authenticated status command.
- SSH integration reads config, known-host metadata, helper scripts and runtime
  metadata; the inspected first-party paths do not parse SSH private-key bytes.
  The external SSH executable handles its authentication.
- User-requested project file reads and ACP text-file requests are general file
  access, not credential discovery. They do not establish a host-wide guarantee
  that an explicitly requested file can never contain credentials.

No other direct Claude/Codex authentication-file content reads were found in the
inspected first-party source. This is a source inventory, not installed or mobile
privacy acceptance. No login, secret-store, cookie-import, SDK or CLI behavior was
changed by the telemetry fix.
