Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)

# Dependency notices

`npm-inventory.json` records the installed production dependency closure of the desktop, server and web workspaces. `npm/` preserves original package notice files and explicitly labelled README license sections. The inventory separates a package's license metadata from supplied license text and lists uninstalled optional packages. It includes installed platform variants for completeness; not every listed package is present in an Apple silicon app bundle.

Run `node scripts/collect-third-party-notices.mjs` after installing the locked dependencies to refresh the inventory. Additional exact-version upstream notices are retained alongside the inventory for packages whose archives omit a standalone license. See `package-metadata-gaps.md` for their source and scope.

Electron's exact runtime `LICENSES.chromium.html` is copied during packaging and must not be replaced with a different release's notice. Turnless is licensed under Apache-2.0 (LICENSE). T3 Code's original MIT notice is in T3-LICENSE. Third-party components keep their own licences; nothing here relicenses a dependency or provider executable.
