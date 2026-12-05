import { describe, expect, it } from "vite-plus/test";

import {
  projectAccountScopeStateKey,
  projectGroupTitleNeedsUpdate,
} from "./ProjectSettingsPanel.logic";

describe("projectGroupTitleNeedsUpdate", () => {
  it("updates divergent member titles even when the next title is the derived group label", () => {
    expect(
      projectGroupTitleNeedsUpdate(["local-title", "remote-title"], "Repository name", true),
    ).toBe(true);
  });

  it("skips an untouched blur when the derived label differs from member titles", () => {
    expect(projectGroupTitleNeedsUpdate(["repo-slug", "repo-slug"], "Repository Name", false)).toBe(
      false,
    );
  });

  it("skips an update when every member already has the next title", () => {
    expect(projectGroupTitleNeedsUpdate(["Shared name", "Shared name"], "Shared name", true)).toBe(
      false,
    );
  });
});

describe("projectAccountScopeStateKey", () => {
  it("distinguishes allow-all from an explicit empty selection after hydration", () => {
    expect(projectAccountScopeStateKey([{ allowedProviderInstanceIds: null }])).not.toBe(
      projectAccountScopeStateKey([{ allowedProviderInstanceIds: [] }]),
    );
    expect(projectAccountScopeStateKey([{}])).toBe(
      projectAccountScopeStateKey([{ allowedProviderInstanceIds: null }]),
    );
  });

  it("tracks each member of a grouped project", () => {
    expect(
      projectAccountScopeStateKey([
        { allowedProviderInstanceIds: ["codex_work"] },
        { allowedProviderInstanceIds: ["codex_company"] },
      ]),
    ).not.toBe(
      projectAccountScopeStateKey([
        { allowedProviderInstanceIds: ["codex_work"] },
        { allowedProviderInstanceIds: ["codex_work"] },
      ]),
    );
  });
});
