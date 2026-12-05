# Turnless

Turnless is a local app for running an agent team. Give work to an agent, follow progress in the Inbox and Outcomes, and keep the shared record on a local Board. The desktop app, Board and agents work without a Turnless account or hosted service.

Turnless is based on [T3 Code](https://github.com/pingdotgg/t3code), at upstream commit [`09e8de9`](https://github.com/pingdotgg/t3code/commit/09e8de9c655ae85410bf6b00446f272a01da81c7). T3 provides the underlying provider, server and desktop integrations.

## Install on an Apple silicon Mac

Download the signed app from [turnless.sh/download/mac](https://turnless.sh/download/mac). Extract the ZIP, move the app into Applications, then open it. The install guide is at [turnless.sh/docs/install](https://turnless.sh/docs/install). Official release builds are signed with an Apple Developer ID and notarised; source builds are local development builds.

## Build from source

You need an Apple silicon Mac, Xcode Command Line Tools, Node.js 24 and pnpm 11. The repository includes the Board source archive. Dependencies are installed from npm; no company credentials or private configuration are needed.

```sh
pnpm install --frozen-lockfile
node turnless/build.mjs "$PWD/output" 0.1.0-local.1 dev
```

Use an unused version for each build. The ZIP is written into `output`. Source and Dev builds use `.turnless` workspace folders, isolated app data, no hosted endpoints, no subscription-account failover and no automatic updates. Configure your provider through the first-run screen. Your provider's subscription or API charges are separate from Turnless.

For development, run `TURNLESS_BUILD=1 TURNLESS_BRAND=dev pnpm dev:desktop`. Run `pnpm typecheck` to check the source. Optional Linux native-helper checks skip if libsecret development files are unavailable.

## First run

Choose Claude or Codex, install its CLI if needed and sign in through the provider's own flow, or configure your own API key. Create your company/team and give an agent a task. Turnless stores the Board, settings and agent state locally. There is no app EULA agreement gate.

## Free app and optional hosted services

The local desktop app, local Board and agent coordination are free to use and self-host. Optional hosted services offer mobile reach, scratch-file storage and integrations. They are separate from the app and require explicit configuration and opt-in or sign-in. Cloning this repository does not connect you to them.

The relay source is included in `turnless/relay`; you can deploy your own. Account/payment and hosted storage backends are separate services. [Service configuration](docs/service-configuration.md) describes endpoints and data flow. To build an official distribution or a fork with your own services, supply an external JSON brand using `TURNLESS_BRAND_FILE`. Do not commit credentials or private brand files.

## Licence and attribution

Turnless, its relay and its Board engine use [Apache-2.0](LICENSE). Original T3 Code remains under its [MIT notice](T3-LICENSE). Preserve [NOTICE](NOTICE), the [third-party notices](THIRD_PARTY_NOTICES.md), and historical component licences in `turnless/notices/`. Dependencies and provider executables retain their own licences and terms. See [TRADEMARKS.md](TRADEMARKS.md) before publishing a modified build under a different name.

Contributions use Apache-2.0 and DCO sign-off; see [CONTRIBUTING.md](CONTRIBUTING.md). Use [private vulnerability reporting](SECURITY.md) for security issues.
