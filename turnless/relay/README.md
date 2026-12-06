Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
# relay.example.invalid

A Cloudflare Worker for Turnless Mobile. It has two jobs:

- **Reach.** The phone reaches its Mac from anywhere at a stable `https://<slug>-m.example.invalid`. The Mac keeps one signed outbound WebSocket to its own Durable Object (`MacRelay`, `src/macRelay.ts`). That Durable Object passes the phone's HTTP requests and WebSockets over it as JSON frames (`src/bridge.ts`). There is no per-Mac tunnel or DNS record, and the user needs no Cloudflare account. For internal testing only, it can instead create a named Cloudflare Tunnel per Mac (`https://mac-<slug>.example.invalid`).
- **Push.** It relays "needs you" and "done" notifications to APNs. Payloads carry a short title and IDs only.

Macs authenticate with their Ed25519 environment key (`apps/server/src/cloud/environmentKeys.ts`). The relay knows a Mac only by its **Mac ID**: the base64url SHA-256 of that public key. Because the ID is the key's hash, nobody can claim another Mac's ID, and the environment ID never reaches the relay. `POST /v1/macs` registers the key (proof of possession). After that, every call is signed (`src/signing.ts`) over the method, path, Mac ID, timestamp, a single-use nonce and the body. Stale timestamps and reused nonces are refused. This relay itself has no user-account database. It handles routing metadata, public keys and APNs requests, and can see the HTTP/WebSocket traffic it forwards; choose a relay operator you trust.

A Mac is let in by one of three things: `MOBILE_GATE = "open"`, its Mac ID in `MOBILE_ALLOWED`, or a yes from the operator's account service. The last is optional: set `ACCOUNTS_ORIGIN` and the secret `ACCOUNTS_RELAY_SECRET`, and the relay asks `GET <origin>/v1/relay/mac-plan?macId=<Mac ID>` with the secret in `X-Turnless-Relay`, expecting `{"active": true|false}` (`src/accountPlan.ts`). A yes is kept five minutes and a no twenty seconds; with no answer the relay stays closed, except that a Mac that was paid within the last hour is carried through an outage. A service binding named `ACCOUNTS` is used instead of a public fetch when present.

| Route                                                                          | Purpose                                                                                                                           |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/macs`                                                                | Register the Mac's public key (signed with that key; the Mac ID must be its hash). 20 an hour per client address.                 |
| `POST /v1/endpoint`                                                            | Returns `{url, connectUrl}`: the Mac's phone-facing address (stable) and the socket to hold open.                                 |
| `GET /v1/connect` (WebSocket, signed, empty body)                              | The Mac's connector socket. Replaces any earlier one for the same Mac.                                                            |
| any request to `<slug>-m.example.invalid`                                          | Phone traffic, carried to that Mac. The relay never authenticates phones; Turnless's own auth does.                               |
| `POST /v1/tunnel` `{port}`                                                     | Returns `{url, connectorToken}` for `cloudflared tunnel run --token`. Creates the tunnel once; afterwards it only moves the port. |
| `POST /v1/push` `{deviceToken, environment, title, data, badge?, collapseId?}` | Sends one push. Rate-limited to 120 an hour per Mac. If the token is gone, it answers `unregistered: true`.                       |

Official hosted reach, tunnels and push are optional paid Mobile features; this relay can be self-hosted. Deploying needs Workers Scripts and D1 edit on the account, plus Workers Routes and DNS edit on example.invalid; the running Worker holds no Cloudflare credential. The gate is closed by default: any registered Mac may get an address, but only a Mac in `MOBILE_ALLOWED` (comma-separated Mac IDs, set at deploy) or one the account service says yes to may connect, push or receive phone traffic. `MOBILE_GATE=open` would admit any Mac and is not for the beta.

## Self-hosting

1. `wrangler d1 create turnless-relay`, then copy the ID into `wrangler.toml`.
2. `wrangler d1 execute turnless-relay --remote --file schema.sql`. A database created for protocol v1 (environment IDs) is migrated once instead. If it holds Macs, use `migrations/0002_preserve_v1.ts`: it turns the live v1 rows into SQL that keeps each Mac under its Mac ID, computed from the key the Mac registered. The SQL refuses to run unless the live table still holds exactly those rows, and keeps them as `macs_v1` for rollback (`--rollback` prints the way back). It also prints each Mac ID. Don't allowlist a printed ID on its own: v1 let the first key to register an environment ID win it, so a v1 row's key isn't proof of whose Mac it is. `MOBILE_ALLOWED` takes the Mac ID shown on the Mac itself (Settings > Connections > Reach from anywhere), and only if it equals the printed one. `migrations/0002_mac_identity.sql` is only for an empty v1 database.
3. Configure your own domain (example.invalid below is a placeholder): add one proxied wildcard record `*.example.invalid` (e.g. `AAAA 100::`). Specific records (apex, www, mail) still win. Add a Worker route `*-m.<your-domain>/*` in your private deployment file to send every Mac's address to the Worker, and Universal SSL covers one level of subdomain.
4. Set the variable `APNS_KEY_ID`.
5. Set the secret: `wrangler secret put APNS_KEY_P8`. Leave `CF_API_TOKEN`, `CF_ACCOUNT_ID` and `CF_ZONE_ID` unset. The relay needs no Cloudflare API token at runtime, and without one the internal-testing tunnel route (`POST /v1/tunnel`) answers 503.
6. `wrangler deploy`. The first deploy applies the Durable Object migration (`v1`, SQLite-backed `MacRelay`, which runs on Workers Free).

Hosts: the API answers only on `API_HOSTS` (empty by default). A `<slug>-m.example.invalid` address reaches a Durable Object only if a registered, allowed Mac holds that slug. Malformed or deeper hosts fail before any storage access, and a well-formed slug costs one indexed read. Unknown slugs, not-allowed slugs and every other host get the same 404. A storage failure answers 503 without forwarding.

Fault reports are optional and off by default. `wrangler secret put FAULTS_DSN` with the DSN of your own Sentry-format collector makes the relay report an unexpected failure there: the error's name, message and stack and the relay's own route, masked first. No header, body, host name, Mac ID or path of phone traffic is read.

Tests: `pnpm exec vp test run turnless/relay`. To try the Worker locally, remove `routes` from a scratch copy of `wrangler.toml` (with routes, `wrangler dev` rewrites every request's host to the first route). Then run `wrangler dev --local --var API_HOSTS:127.0.0.1` and send phone requests with `Host: <slug>-m.example.invalid`.

Cost: idle Macs cost nothing. Keepalives are answered by the runtime without waking the Durable Object, and hibernation holds the sockets. Workers Free allows 100,000 requests a day. A phone HTTP call counts for the Worker and the Durable Object; WebSocket messages count 20 to 1.

## Private phone-to-Mac traffic (planned)

Today the relay can read the bodies it forwards. The plan keeps routing metadata in clear and encrypts the content end to end:

- **In clear:** the method, the path, the Mac ID, the `<slug>-m` host, and status codes. The relay needs these to route.
- **Encrypted:** request and response bodies, and every WebSocket frame sent through the bridge.
- **Pairing by QR:** the Mac shows a QR with its X25519 public key and its Mac ID. The phone scans it, sends its own X25519 public key to the Mac over the relay, and both sides derive a shared key with HKDF. The phone keeps the key in its keychain.
- **Keys:** the relay stores no key material. It only sees the public keys during pairing and the ciphertext afterwards.
- **Order:** the Mac side is built and tested on Boat first. The phone side follows once the Mac side passes.
