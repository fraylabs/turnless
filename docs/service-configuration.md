# Optional services and data flow

The desktop app runs a local Effect server and stores its Board and settings on the user's Mac. Agent adapters talk to the AI provider selected by the user, using that user's own CLI login or API key. No Turnless account is required for local work.

Source brand profiles have empty `domains.site`, `domains.relay` and `domains.updates` values. Source builds publish no update configuration. They do not include company credentials, cloud account IDs or private deployment settings.

## External brand configuration

Copy `turnless/brands/public.json` outside this repository and set `TURNLESS_BRAND_FILE` to its absolute path when building. Set a distinct `appId`, `productName`, icons and `.turnless` workspace folder for your distribution. Keep hosted domains empty for a local-only distribution. Private credentials never belong in a brand file.

```sh
TURNLESS_BRAND_FILE=/absolute/path/to/your-brand.json node turnless/build.mjs "$PWD/output" 0.1.0-local.1 custom
```

Only explicitly supplied configuration selects hosted services. The following boundaries are separate:

| Client | Configuration | Data sent and trigger |
| --- | --- | --- |
| Desktop updater | `updateFeed: true` and `domains.updates` in the external brand | Version-manifest and ZIP/blockmap requests after manual Check for updates, or after the user enables Automatic updates. No agent content. |
| Mac remote-access service | `TURNLESS_RELAY_ORIGIN` or an external brand's `domains.relay` | After Reach from anywhere is enabled: Ed25519 public-key registration, signed endpoint request, and outbound relay WebSocket. Phone HTTP/WebSocket requests are forwarded to the Mac; the Mac authenticates them. |
| Mac notification service | The same explicitly configured relay, plus registered phone devices | After phone notification consent: APNs token, notification title and routing data. No call when no relay is configured or no device is registered. |
| Account-linked upstream relay | Explicit `T3CODE_RELAY_URL`, Clerk publishable key and OAuth/JWT configuration | On sign-in/link: authentication and relay provisioning. No credentials or endpoints are configured in source builds; activity publishing separately requires opt-in. |
| Mobile relay client | `TURNLESS_RELAY_URL`, `TURNLESS_CLERK_PUBLISHABLE_KEY`, `TURNLESS_CLERK_JWT_TEMPLATE`, supplied together | Sign-in and the user's chosen relay connection. Local network pairing remains available without these. |
| Provider adapters | User-configured Claude, Codex or another supported provider | Prompts, files and tool results are sent to the chosen provider during agent work. Provider charges and terms apply separately. |

Turnless Cloud scratch storage and ActAs integrations are separate optional hosted services. This source tree has no configured client for either backend and sends no files or account data to them by default. The accounts/payment and Cloud storage backends are not required to build or run the local app.

## Self-hosting the relay

The relay source is included under `turnless/relay`. Its sample Wrangler file has no routes, API hosts, zone or signing team configured and its mobile gate is closed. Supply your own deployment values and secrets externally. The relay requires Cloudflare D1 and Durable Objects; APNs and named tunnels are optional. See its README for the request protocol.

## Privacy and licence

The Apache-2.0 app needs no EULA agreement. Hosted service Terms and Privacy belong at the chosen service's sign-in and checkout. The repository's branding, copyright and historical third-party attribution are not account configuration. See `NOTICE` and `TRADEMARKS.md`.

## History tree seats

When the history tree is enabled for selected company seats, place `history-tree-seats.json` in `TURNLESS_EXPERIMENT_ROOT` as a JSON array of their full thread UUIDs. Include any already-enabled seats when updating the list. View, zoom, delivery and compaction use changes immediately; memory rules apply from the seat's next session. Absent or invalid files enable no seats. Only Claude seats are compacted.

## Company seat settings

First Run records the first seat as the issue lead in the company's private
`company/issues.json`. Administrators can name a default lead and override it
per Board using `boards`, keyed by project ID.

Before updating an existing installation that used the old defaults, seed the
company data root with its current lead, recovery seat, and vault seat. This
command only creates missing settings files and can be run again.

```sh
node scripts/seed-company-seat-settings.mjs "$company_data_root" "$issue_lead" "$recovery_seat" "$vault_seat"
```

`company/service-seats.json` names the fallback for integration recovery when
the original recorder is unavailable. In the installation's company data root
it also names the vault seat used when there is no named ActAs custody owner.
A local installation using the Render identifier diagnostic can supply the
diagnostic seat ID and SHA-256 fingerprint of the configured login path as the
last two arguments. ActAs still checks the seat's grant.

When the installation already uses a meeting name or a restricted mail-code
connection, pass `--settings-stdin` after any diagnostic arguments and feed it
a private JSON document. Use the current values from the installation. For
example:

```json
{
  "meetingProfile": { "displayName": "Fixture Lead", "aliases": ["fixture-lead"] },
  "mailCodeConnection": { "connection": "team-mail-codes", "inboxId": "eml_example" }
}
```

These optional settings create `company/meeting-profile.json` and
`company/mail-code-connection.json` if absent. New meetings save the configured
display name and mention aliases with the meeting. The restricted connection
must have exactly the code-only scope and the configured inbox. Seed the
connection setting before updating an installation that relies on this limit.

To configure an agent Chrome profile, use the desktop state directory's private
`agent-browser-profile.json` with a `name` field containing the exact Chrome
profile name. An existing saved selection is used as-is. Turnless records the
directory when the name resolves to one profile. An ambiguous name without a
saved selection or a missing profile folder stops the operation.
