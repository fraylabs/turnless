Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
# Desktop updates

Source profiles do not configure an update feed. An external brand may opt in using `updateFeed: true` and an explicit `domains.updates` hostname. Packaging then writes a generic electron-updater feed. Stable (`latest` internally) uses `/stable/latest-mac.yml`; Beta (`nightly` internally) uses `/beta/latest-mac.yml`. Beta versions use a `-beta.N` suffix. Single range requests are used.

Automatic updates start off in Turnless builds. The person can enable them in Settings → About, or check and download an update by hand. There is no install-on-quit. Restart to update obtains an administrative admissions pause, waits for live agent sessions and in-flight calls, then restarts. Pending approvals and user input can finish existing turns. Cancel update releases the pause without interrupting work; the engine also expires the pause after 30 minutes. Ordinary task delivery skips starts while this barrier is active.

Use a distinct app name and bundle ID for each fork or QA distribution. Squirrel.Mac checks a replacement against the installed app's designated code-signing requirement before preparing it and again before swapping it. Signed releases must keep a compatible Developer ID requirement.

For isolated updater QA, use `TURNLESS_UPDATE_QA=1 TURNLESS_UPDATE_QA_ID=example TURNLESS_UPDATE_QA_PORT=43881`. Serve signed ZIPs, their blockmaps and manifests only on the configured loopback port. The QA app retains its unique default data directory after native relaunch. Never point test manifests at a distribution feed.
