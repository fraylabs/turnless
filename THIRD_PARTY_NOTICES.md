Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)

# Third-party notices

Turnless is licensed under Apache-2.0 (LICENSE). T3 Code's original MIT notice is in T3-LICENSE. Third-party components keep their own licences; nothing here relicenses a dependency or provider executable.

| Component | Notice |
| --- | --- |
| T3 Code, copyright 2026 T3 Tools Inc. | [Original MIT text](T3-LICENSE) |
| JavaScript production dependencies | [Versioned inventory and original notices](turnless/notices/npm-inventory.json) |
| Native resource monitor dependencies | `native/resource-monitor/Cargo.lock` and `turnless/notices/` |
| Ghostty terminal headers | [MIT text](turnless/notices/Ghostty-LICENSE) |
| Terminal font | [Font license](turnless/notices/Nerd-Font-LICENSE) |
| Adapted vscode-icons artwork | [Attribution](apps/web/THIRD_PARTY_NOTICES.md) and [full license](turnless/notices/vscode-icons-LICENSE) |
| Agent browser: Chromium revision 1726566 (commit `226744f8b50061e466628f974507e9eafc7ab260`, version 158.0.8123.0), Apple silicon macOS and x64 Linux builds | [Credits of this exact build](apps/desktop/agent-browser-credits.html) (r1726566, commit `226744f8b50061e466628f974507e9eafc7ab260`, version 158.0.8123.0, from the release tarball with sha256 `0a7cd4326b6866cff66c4758a7d16d343b2565f4803ca83d7981e13a17122dbe`), generated with Chromium's `tools/licenses/licenses.py` from the source below and shipped as `agent-browser/CREDITS.html`; [matching upstream source](https://chromium.googlesource.com/chromium/src/+/226744f8b50061e466628f974507e9eafc7ab260), also Google's [release source tarball](https://commondatastorage.googleapis.com/chromium-browser-official/chromium-158.0.8123.0.tar.xz) (sha256 `0a7cd4326b6866cff66c4758a7d16d343b2565f4803ca83d7981e13a17122dbe`) |
| Agent desktop: agent-desktop v1.0.2 (commit `a47ed664e0db00d1d4df364eb3fe8a5599882f3c`), Apple silicon macOS build, Apache-2.0 | [Apache-2.0 text](apps/desktop/agent-desktop-LICENSE.txt), shipped as `agent-desktop/LICENSE.txt`; [credits of its Rust crates](apps/desktop/agent-desktop-credits.html), generated with cargo-about from the source below for `aarch64-apple-darwin`, plus the statically linked Rust standard library's licence files and the crates.io packages in its Cargo.lock (all targets; this build links a subset) at the rustc commit read from the release binary, and shipped as `agent-desktop/CREDITS.html`; [matching upstream source](https://github.com/vercel-labs/agent-desktop/tree/a47ed664e0db00d1d4df364eb3fe8a5599882f3c) and the [release archive](https://github.com/vercel-labs/agent-desktop/releases/download/v1.0.2/agent-desktop-v1.0.2-aarch64-apple-darwin.tar.gz) (sha256 `7bee385196d7b478de80cf05ca4304aaa38f0eba593b3406ad3c247c1773be19`; bundled binary sha256 `bf0a3c9256512f2f57288d37ccd17d7f03665fccc53c2f74011a49b98e61ba59`) |

The agent browser is Google's Chromium snapshot build, shipped as built apart from code signing, in `agent-browser/` beside its `manifest.json`. Its credits are regenerated from the release source of each bundled build. The agent-desktop CLI is the upstream release binary, shipped unmodified apart from code signing in `agent-desktop/` beside its `manifest.json`, `LICENSE.txt` and `CREDITS.html`; its crate credits are regenerated from the tagged source on every bump.

The macOS app retains Electron's license and its unmodified `LICENSES.chromium.html`. Those runtime notices cover Chromium and its included components and must remain with redistributed app bundles. Dependency notices copied from installed packages are byte-preserving; their SHA-256 values appear in the inventory.

The Claude Agent SDK has its own license and terms pointer, preserved from the installed exact version in the npm notice inventory. Claude Code is installed and authenticated by the end user through the provider's own flow. Turnless does not include model access or relicense that executable. See [Anthropic's legal and compliance documentation](https://code.claude.com/docs/en/legal-and-compliance) for its applicable terms and authentication requirements.

Packages whose archives omit a standalone notice are identified in [the metadata notes](turnless/notices/package-metadata-gaps.md). Their declared licenses, exact package metadata hashes and available upstream texts remain separate records; no missing attribution is silently invented.
