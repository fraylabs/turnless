Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
# Turnless modules

These modules integrate the local Board with the desktop, server and web UI. See the root README for installation and source builds. The Board engine is vendored as a source archive in `vendor/board.tgz`, under Apache-2.0, with the historical MIT release notice retained.

`modules/runtime-files.json` lists additional runtime files copied into a desktop build. TypeScript integrations compile into the existing app bundles. Provider admission, persisted command receipts and idle-only delivery remain server responsibilities. Keep these boundaries when carrying changes from T3 upstream.
