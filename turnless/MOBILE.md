Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
# Mobile configuration

The mobile client pairs with a Turnless server. Local-network pairing does not require a hosted account. Optional remote access uses a configured relay, and APNs push uses the same relay only after the phone grants notification permission.

A source mobile build has no relay or account configuration. To build your own authenticated relay client, supply all three values together: `TURNLESS_RELAY_URL`, `TURNLESS_CLERK_PUBLISHABLE_KEY` and `TURNLESS_CLERK_JWT_TEMPLATE`. The relay URL must use HTTPS without credentials, query or fragment. Use your own `TURNLESS_IOS_BUNDLE_ID`, `TURNLESS_IOS_TEAM_ID` and increasing `TURNLESS_IOS_BUILD_NUMBER` when signing a distribution. No signing account or keys are included.

`turnless/mobile-config.ts` removes upstream service values, telemetry and update endpoints from the Expo configuration. `apps/mobile/plugins/withTurnlessXcodeEnv.cjs` preserves only explicitly supplied build values through Xcode's bundle step. See `turnless/relay/README.md` for self-hosting and `docs/service-configuration.md` for data flow.
