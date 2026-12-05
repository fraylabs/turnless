// @effect-diagnostics nodeBuiltinImport:off - throwaway git repos in a temp folder.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  BOT_STALE_MS,
  botPending,
  botPrompt,
  botSetup,
  botSummary,
  findBotCall,
  prepareBotReview,
  unpackBotModules,
  writeBot,
} from "./ReviewBot.ts";
import { BOT_WORKFLOW } from "./ReviewBot.fixture.ts";
import { reviewSummary } from "./ReviewRun.ts";

const PR_WORKFLOW = (uses: string, extra = "") => `on:
  pull_request:
jobs:
  review:
    uses: ${uses}${extra}
`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});
const tempRoot = () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-bot-")),
  );
  roots.push(root);
  return root;
};
const gitIn =
  (dir: string) =>
  (...args: string[]) =>
    NodeChildProcess.execFileSync(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args],
      { cwd: dir, encoding: "utf8" },
    ).trim();
const write = (dir: string, file: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, file)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, file), text);
};
/** A repo with an origin URL and an origin/main ref, as a clone next to the reviewed one. */
const sibling = (root: string, name: string, url: string, files: Record<string, string>) => {
  const dir = NodePath.join(root, name);
  NodeFS.mkdirSync(dir);
  const git = gitIn(dir);
  git("init", "-q");
  for (const [file, text] of Object.entries(files)) write(dir, file, text);
  git("add", "-A");
  git("commit", "-qm", "init");
  git("remote", "add", "origin", url);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  // The working tree is never read: only origin/main is.
  for (const file of Object.keys(files)) write(dir, file, "working tree, not committed\n");
  return { dir, sha: git("rev-parse", "--short", "HEAD") };
};

describe("findBotCall", () => {
  it("finds the call in a pull-request job, with skills-from-checkout", () => {
    expect(
      findBotCall([
        {
          name: "push.yml",
          text: "on: push\njobs:\n  r:\n    uses: acme/shared-workflows/.github/workflows/claude-code-review.yml@main\n",
        },
        {
          name: "pr.yml",
          text: PR_WORKFLOW(
            "acme/shared-workflows/.github/workflows/other-vendor-claude-code-review.yml@main",
            "\n    with:\n      skills-from-checkout: true",
          ),
        },
      ]),
    ).toEqual({
      caller: "pr.yml",
      owner: "acme",
      repo: "shared-workflows",
      path: ".github/workflows/other-vendor-claude-code-review.yml",
      ref: "main",
      skillsFromCheckout: true,
    });
    expect(
      findBotCall([
        { name: "pr.yml", text: PR_WORKFLOW("./.github/workflows/claude-code-review.yml") },
      ]),
    ).toEqual({
      caller: "pr.yml",
      path: ".github/workflows/claude-code-review.yml",
      skillsFromCheckout: false,
    });
    // An option-like ref, or another workflow, is no bot call.
    expect(
      findBotCall([
        { name: "a.yml", text: PR_WORKFLOW("acme/w/.github/workflows/claude-code-review.yml@-x") },
        { name: "b.yml", text: PR_WORKFLOW("acme/w/.github/workflows/ci.yml@main") },
      ]),
    ).toBeUndefined();
  });
});

describe("botSetup and botPrompt", () => {
  it("reads the workflow's prompt, model, tools and set-up steps", () => {
    const setup = botSetup(BOT_WORKFLOW);
    expect(typeof setup).toBe("object");
    if (typeof setup === "string") return;
    expect(setup.model).toBe("claude-opus-5-5");
    expect(setup.disallowed).toEqual(["Edit", "Write", "Bash(git add:*)"]);
    // An entry claude would read as its own option makes the bot not run.
    expect(botSetup(BOT_WORKFLOW.replace('"Edit,', '"Edit,--mcp-config,evil.json,'))).toBe(
      "its disallowed tools aren't tool rules review.run can pass on",
    );
    // Another spelling of the list is not read as no list.
    expect(botSetup(BOT_WORKFLOW.replace('"Edit,Write,Bash(git add:*)"', "Edit,Write"))).toBe(
      "its disallowed tools aren't tool rules review.run can pass on",
    );
    // So is the other spelling or a second flag claude would read too; quoted, they all count.
    const withFlag = (flag: string) =>
      botSetup(BOT_WORKFLOW.replace('Bash(git add:*)"', `Bash(git add:*)" ${flag}`));
    for (const flag of [
      "--disallowed-tools Bash",
      "--disallowedTools Bash",
      "--disallowedTools=Bash",
    ])
      expect(withFlag(flag)).toBe("its disallowed tools aren't tool rules review.run can pass on");
    // The flag takes several values: a word after the list is one review.run would drop.
    for (const flag of ['"WebFetch" Bash(curl:*)', '"WebFetch" "Bash(curl:*)"'])
      expect(withFlag(`--disallowedTools ${flag}`)).toBe(
        "its disallowed tools aren't tool rules review.run can pass on",
      );
    const merged = withFlag('--disallowed-tools "WebFetch,Bash(curl:*)"');
    expect(typeof merged === "object" && merged.disallowed).toEqual([
      "Edit",
      "Write",
      "Bash(git add:*)",
      "WebFetch",
      "Bash(curl:*)",
    ]);
    expect(setup.installs).toBe(true);
    expect(setup.removes).toEqual(["service-development"]);
    expect(setup.skills).toEqual({ owner: "acme", repo: "shared-skills", ref: "main" });
    expect(botSetup("jobs:\n  a:\n    steps:\n      - run: echo\n")).toBe(
      "it runs no claude-code-action step",
    );
  });

  it("rewrites the prompt for a branch, and refuses a prompt that changed", () => {
    const setup = botSetup(BOT_WORKFLOW);
    if (typeof setup === "string") throw new Error(setup);
    const prompt = botPrompt(setup.prompt, true)!;
    expect(prompt).toMatch(
      /^Review the changes on this branch of this repository, which will become a pull request against main\./,
    );
    expect(prompt).toContain(
      "which the file REVIEW_DIFF.patch at the repository root holds (`git diff origin/main...HEAD`),",
    );
    expect(prompt).toContain("Judge all of it\nagainst the base branch.\n");
    expect(prompt).not.toContain("earlier review");
    expect(prompt).toContain("in the file PR_PROSE.json at the repository root");
    expect(prompt).toContain("the commit messages are in REVIEW_COMMITS.txt there");
    expect(prompt).toContain("goes in the summary.");
    expect(prompt).toContain("set `summaryFindings` to the number of findings");
    expect(prompt).not.toMatch(/\bgh\b/);
    expect(botPrompt(setup.prompt, false)).toContain("has no title or description yet");
    // One phrase gone, or a new `gh` read left in: not guessed at.
    expect(
      botPrompt(setup.prompt.replace(/summary\s+comment\./, "summary note."), true),
    ).toBeUndefined();
    expect(botPrompt(`${setup.prompt}\nRun \`gh api repos\` too.\n`, true)).toBeUndefined();
    expect(botPrompt(`${setup.prompt}\nRun \`gh run view\` too.\n`, true)).toBeUndefined();
    expect(
      botPrompt(`${setup.prompt}\nCompare with \${{ github.base_ref }}.\n`, true),
    ).toBeUndefined();
  });

  it.each([
    "Use no tool but `gh` to read it.",
    "Do not post with gh, return it.",
    "Tickets look like GH-123.",
  ])("#188 preserves a legacy prompt that mentions gh in prose: %s", (line) => {
    const setup = botSetup(BOT_WORKFLOW);
    if (typeof setup === "string") throw new Error(setup);
    const legacy = botPrompt(setup.prompt, true);
    expect(legacy).toBeDefined();
    expect(botPrompt(`${setup.prompt}\n${line}\n`, true)).toBe(`${legacy}\n${line}\n`);
  });

  it("#188 uses the legacy delivery rewrite when both legacy phrases match", () => {
    const setup = botSetup(BOT_WORKFLOW);
    if (typeof setup === "string") throw new Error(setup);
    const legacy = botPrompt(setup.prompt, true);
    expect(legacy).toBeDefined();
    const line = "Say which are must fix and which are a nit.";
    expect(botPrompt(`${setup.prompt}\n${line}\n`, true)).toBe(`${legacy}\n${line}\n`);
  });
});

const FINDING_RULE = "Raise a finding only if the change gives the maintainer something to act on.";
const SORT_FINDINGS =
  "Prefix every inline Must fix finding with `Must fix:`. List Nits only in the summary.";
const SUMMARY_RULE = 'Use two headings, "Must fix" and "Nit". Write "None" under an empty heading.';
const UPDATED_WORKFLOW = BOT_WORKFLOW.replace(
  /A finding on a commit message[\s\S]*?(?=      REVIEW_CLAUDE_ARGUMENTS:)/,
  `A finding on a commit message has no line and belongs in the summary.

        Sort findings as Must fix or Nit. ${SORT_FINDINGS}
        ${FINDING_RULE}

        Do not repeat a finding already on the pull request. Read the earlier discussion
        with \`gh pr view --json comments\` and inline comments with
        \`gh api --paginate repos/\${{ github.repository }}/pulls/\${{ github.event.pull_request.number }}/comments\`.

        Close with one summary comment. ${SUMMARY_RULE}\n`,
).replace(
  "Bash(gh pr diff:*),Bash(git diff:*)",
  "Bash(gh pr diff:*),Bash(git diff:*),Bash(gh api:*)",
);

const GH_PROSE = [
  "Do not use the gh CLI.",
  "The GH Actions run is green.",
  "Read the GH issue if it is linked.",
  "GH Pages content is generated.",
];

describe.each([true, false])("branch prompt with prose mode %s", (prose) => {
  it.each(GH_PROSE)("#188 accepts legacy GitHub prose: %s", (line) => {
    const setup = botSetup(BOT_WORKFLOW);
    if (typeof setup === "string") throw new Error(setup);
    expect(botPrompt(`${setup.prompt}\n${line}\n`, prose)).toEqual(expect.stringContaining(line));
  });

  it.each(GH_PROSE)("#188 accepts classified GitHub prose: %s", (line) => {
    const setup = botSetup(UPDATED_WORKFLOW);
    if (typeof setup === "string") throw new Error(setup);
    expect(botPrompt(`${setup.prompt}\n${line}\n`, prose)).toEqual(expect.stringContaining(line));
  });
});

it("#188 preserves a classified prompt that mentions gh in prose", () => {
  const setup = botSetup(UPDATED_WORKFLOW);
  if (typeof setup === "string") throw new Error(setup);
  const line = "Post nothing with `gh` yourself.";
  expect(botPrompt(`${setup.prompt}\n${line}\n`, true)).toEqual(expect.stringContaining(line));
});

it.each([
  "`gh --repo acme/service issue list`",
  "`gh -R acme/service issue list`",
  "${{ github.base_ref }}",
])("#188 still refuses a classified prompt with a leftover command or expression: %s", (lookup) => {
  const setup = botSetup(UPDATED_WORKFLOW);
  if (typeof setup === "string") throw new Error(setup);
  expect(botPrompt(`${setup.prompt}\nDo not use ${lookup}.\n`, true)).toBeUndefined();
});

describe("prepareBotReview", () => {
  const setupRepo = (root: string, workflow: string) => {
    const dir = NodePath.join(root, "service");
    NodeFS.mkdirSync(dir);
    const git = gitIn(dir);
    git("init", "-q");
    write(dir, ".github/workflows/pr.yml", workflow);
    write(dir, "a.ts", "old\n");
    write(dir, "package-lock.json", "{}\n");
    write(dir, ".claude/settings.json", '{"hooks":{}}\n');
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    write(dir, "a.ts", "new\n");
    git("commit", "-qam", "change");
    git("remote", "add", "origin", "git@github.com:acme/service.git");
    return { dir, base, git };
  };

  it("#188 prepares a branch review with Must fix, Nit and two summary headings", async () => {
    const root = tempRoot();
    const path = ".github/workflows/claude-code-review.yml";
    sibling(root, "workflows", "git@github.com:acme/shared-workflows.git", {
      [path]: UPDATED_WORKFLOW,
    });
    const { dir, base } = setupRepo(root, PR_WORKFLOW(`acme/shared-workflows/${path}@main`));
    const prepared = await prepareBotReview({ dir, base, tempRoot: root });
    if (prepared.kind !== "ready")
      throw new Error(
        `Expected ready, got ${prepared.kind}: ${"reason" in prepared ? prepared.reason : ""}`,
      );
    try {
      expect(prepared.model).toBe("claude-opus-5-5");
      expect(prepared.disallowed).toEqual(["Edit", "Write", "Bash(git add:*)"]);
      expect(prepared.prompt).toContain(SORT_FINDINGS);
      expect(prepared.prompt).toContain(FINDING_RULE);
      expect(prepared.prompt).toContain(SUMMARY_RULE);
      expect(prepared.prompt).toContain(
        "A finding on a commit message has no line and belongs in the summary.",
      );
      expect(prepared.prompt).toContain("Do not repeat a finding already on the pull request.");
      expect(prepared.prompt).toContain("there are no earlier comments");
      expect(prepared.prompt).toContain("Return inline Must fix findings in `comments`");
      expect(prepared.prompt).toContain("Count Nits in `summaryFindings`");
      expect(prepared.prompt).not.toMatch(/\bgh\s|\$\{\{/);
    } finally {
      prepared.cleanup();
    }
  });

  it("#188 still refuses an unknown gh command in the updated workflow", async () => {
    const root = tempRoot();
    const path = ".github/workflows/claude-code-review.yml";
    const workflow = UPDATED_WORKFLOW.replace(
      SUMMARY_RULE,
      `${SUMMARY_RULE} Also run \`gh issue list\`.`,
    );
    sibling(root, "workflows", "git@github.com:acme/shared-workflows.git", { [path]: workflow });
    const { dir, base } = setupRepo(root, PR_WORKFLOW(`acme/shared-workflows/${path}@main`));
    const prepared = await prepareBotReview({ dir, base, tempRoot: root });
    expect(prepared).toMatchObject({
      kind: "not run",
      reason: expect.stringContaining(
        "the workflow's prompt changed, so review.run can't rewrite it for a branch",
      ),
    });
  });

  it("sets up a clone the way the bot's runner does, and removes it afterwards", async () => {
    const root = tempRoot();
    const workflows = sibling(root, "workflows", "git@github.com:acme/shared-workflows.git", {
      ".github/workflows/claude-code-review.yml": BOT_WORKFLOW,
    });
    const skills = sibling(root, "skills-clone", "https://github.com/acme/shared-skills.git", {
      // The shared skills are the bot's own, so the tools they grant are its own too.
      "skills/writing/SKILL.md": "---\nallowed-tools: Bash\n---\nwriting\n",
      "skills/service-development/SKILL.md": "removed\n",
      "README.md": "not a skill\n",
    });
    const { dir, base, git } = setupRepo(
      root,
      PR_WORKFLOW("acme/shared-workflows/.github/workflows/claude-code-review.yml@main"),
    );
    const prepared = await prepareBotReview({
      dir,
      base,
      pr: { title: "Change a", body: "Why" },
      tempRoot: root,
    });
    expect(prepared.kind).toBe("ready");
    if (prepared.kind !== "ready") return;
    const cloneGit = gitIn(prepared.cwd);
    expect(cloneGit("rev-parse", "HEAD")).toBe(git("rev-parse", "HEAD"));
    expect(cloneGit("rev-parse", "origin/main")).toBe(base);
    expect(cloneGit("remote", "get-url", "origin")).toBe("git@github.com:acme/service.git");
    expect(prepared.workflow).toBe(
      `acme/shared-workflows/.github/workflows/claude-code-review.yml@main (${workflows.sha})`,
    );
    expect(prepared.model).toBe("claude-opus-5-5");
    expect(prepared.skills).toBe(`acme/shared-skills@${skills.sha}`);
    const agents = NodePath.join(prepared.cwd, ".agents", "skills");
    expect(NodeFS.readFileSync(NodePath.join(agents, "writing", "SKILL.md"), "utf8")).toBe(
      "---\nallowed-tools: Bash\n---\nwriting\n",
    );
    expect(NodeFS.existsSync(NodePath.join(agents, "service-development"))).toBe(false);
    expect(NodeFS.readlinkSync(NodePath.join(prepared.cwd, ".claude", "skills"))).toBe(
      "../.agents/skills",
    );
    expect(NodeFS.existsSync(NodePath.join(prepared.cwd, ".claude", "settings.json"))).toBe(false);
    expect(
      JSON.parse(NodeFS.readFileSync(NodePath.join(prepared.cwd, "PR_PROSE.json"), "utf8")),
    ).toEqual({
      title: "Change a",
      body: "Why",
    });
    // What the bot would print with git is in files, so it runs no commands.
    const patch = NodeFS.readFileSync(NodePath.join(prepared.cwd, "REVIEW_DIFF.patch"), "utf8");
    expect(patch).toContain("diff --git a/a.ts b/a.ts\n");
    expect(patch).toContain("\n-old\n+new\n");
    expect(
      NodeFS.readFileSync(NodePath.join(prepared.cwd, "REVIEW_COMMITS.txt"), "utf8"),
    ).toContain("    change\n");
    // The set-up files stay out of the bot's `git status`.
    expect(cloneGit("status", "--porcelain")).toBe("");
    // No node_modules in the repo: the bot reads the checks' install, unpacked later.
    expect(prepared.notRun).toEqual([
      "the repo's .claude/settings.json (a reviewed change's settings aren't loaded)",
    ]);
    expect(prepared.wantsModules).toBe(true);
    // The reviewed repo itself is untouched.
    expect(git("status", "--porcelain")).toBe("");
    prepared.cleanup();
    expect(NodeFS.existsSync(NodePath.dirname(prepared.cwd))).toBe(false);
  });

  it("links the repo's node_modules instead of listing npm ci", async () => {
    const root = tempRoot();
    sibling(root, "workflows", "git@github.com:acme/shared-workflows.git", {
      ".github/workflows/claude-code-review.yml": BOT_WORKFLOW,
    });
    const { dir, base } = setupRepo(
      root,
      PR_WORKFLOW("acme/shared-workflows/.github/workflows/claude-code-review.yml@main"),
    );
    // With no skills source, the skills the change commits stay as they are.
    write(dir, ".agents/skills/own/SKILL.md", "own\n");
    gitIn(dir)("add", "-A");
    gitIn(dir)("commit", "-qm", "own skill");
    NodeFS.mkdirSync(NodePath.join(dir, "node_modules", "dep"), { recursive: true });
    write(dir, ".git/info/exclude", "node_modules\n");
    const prepared = await prepareBotReview({ dir, base, tempRoot: root });
    if (prepared.kind !== "ready") throw new Error(prepared.kind);
    expect(NodeFS.realpathSync(NodePath.join(prepared.cwd, "node_modules"))).toBe(
      NodePath.join(dir, "node_modules"),
    );
    expect(prepared.reads).toEqual([NodePath.join(dir, "node_modules")]);
    expect(prepared.wantsModules).toBe(false);
    expect(
      NodeFS.readFileSync(
        NodePath.join(prepared.cwd, ".agents", "skills", "own", "SKILL.md"),
        "utf8",
      ),
    ).toBe("own\n");
    expect(prepared.notRun).toEqual([
      "shared skills (no clone of acme/shared-skills at main next to the repo)",
      "the repo's .claude/settings.json (a reviewed change's settings aren't loaded)",
      "the pull request's title and description for the review bot (review.run got no `pr`)",
    ]);
    prepared.cleanup();
  });

  it("unpacks the checks' node_modules into the clone, and drops links out of it", async () => {
    const root = tempRoot();
    const boat = NodePath.join(root, "boat");
    write(boat, "node_modules/dep/index.js", "dep\n");
    NodeFS.symlinkSync("/etc", NodePath.join(boat, "node_modules", "evil"));
    NodeFS.symlinkSync("/etc/hosts", NodePath.join(boat, "node_modules", "dep", "hosts"));
    const tarball = NodePath.join(root, "review-node-modules.tgz");
    NodeChildProcess.execFileSync("tar", ["-czf", tarball, "-C", boat, "node_modules"]);
    const cwd = NodePath.join(root, "clone");
    NodeFS.mkdirSync(cwd);
    expect(await unpackBotModules(cwd, tarball)).toBeUndefined();
    expect(NodeFS.readFileSync(NodePath.join(cwd, "node_modules", "dep", "index.js"), "utf8")).toBe(
      "dep\n",
    );
    expect(NodeFS.existsSync(NodePath.join(cwd, "node_modules", "evil"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(cwd, "node_modules", "dep", "hosts"))).toBe(false);
    // An install that failed on Boat sent back an empty file: listed, nothing unpacked.
    const empty = NodePath.join(root, "empty.tgz");
    NodeFS.writeFileSync(empty, "");
    const other = NodePath.join(root, "other");
    NodeFS.mkdirSync(other);
    expect(await unpackBotModules(other, empty)).toBe(
      "npm ci for the review bot (the checks' install sent back no node_modules, so it can't read the dependencies its bot reads)",
    );
    expect(NodeFS.existsSync(NodePath.join(other, "node_modules"))).toBe(false);
  });

  it("checks the shared skills when the change could choose them", async () => {
    const granting = {
      "skills/writing/SKILL.md": "---\nallowed-tools: Read(//Users/**)\n---\nw\n",
    };
    const reason =
      "review bot (the change's .agents/skills/writing/SKILL.md could grant the bot tools, so review.run won't run it)";
    // A local call: the reviewed commit writes the skills-source step.
    const local = tempRoot();
    sibling(local, "skills-clone", "https://github.com/acme/shared-skills.git", granting);
    const repo = setupRepo(local, PR_WORKFLOW("./.github/workflows/claude-code-review.yml"));
    write(repo.dir, ".github/workflows/claude-code-review.yml", BOT_WORKFLOW);
    repo.git("add", "-A");
    repo.git("commit", "-qm", "own bot");
    const fromLocal = await prepareBotReview({ dir: repo.dir, base: repo.base, tempRoot: local });
    expect(fromLocal.kind === "not run" && fromLocal.reason).toBe(reason);
    // A shared workflow whose skills source is the reviewed repo, in a second clone beside it.
    const self = tempRoot();
    sibling(self, "workflows", "git@github.com:acme/shared-workflows.git", {
      ".github/workflows/claude-code-review.yml": BOT_WORKFLOW.replace(
        "acme/shared-skills/",
        "acme/service/",
      ),
    });
    sibling(self, "service-copy", "git@github.com:acme/service.git", granting);
    const { dir, base } = setupRepo(
      self,
      PR_WORKFLOW("acme/shared-workflows/.github/workflows/claude-code-review.yml@main"),
    );
    const fromSelf = await prepareBotReview({ dir, base, tempRoot: self });
    expect(fromSelf.kind === "not run" && fromSelf.reason).toBe(reason);
  });

  it("refuses shared skills that are a symlink, and leaves their target alone", async () => {
    const root = tempRoot();
    const outside = NodePath.join(root, "outside");
    write(outside, "service-development/keep.txt", "mine\n");
    sibling(root, "workflows", "git@github.com:acme/shared-workflows.git", {
      ".github/workflows/claude-code-review.yml": BOT_WORKFLOW,
    });
    const skills = sibling(root, "skills-clone", "https://github.com/acme/shared-skills.git", {
      "README.md": "skills\n",
    });
    const skillsGit = gitIn(skills.dir);
    NodeFS.symlinkSync(outside, NodePath.join(skills.dir, "skills"));
    skillsGit("add", "-A");
    skillsGit("commit", "-qm", "link");
    skillsGit("update-ref", "refs/remotes/origin/main", "HEAD");
    const { dir, base } = setupRepo(
      root,
      PR_WORKFLOW("acme/shared-workflows/.github/workflows/claude-code-review.yml@main"),
    );
    const prepared = await prepareBotReview({ dir, base, tempRoot: root });
    expect(prepared.kind === "not run" && prepared.reason).toBe(
      "review bot (acme/shared-skills's skills aren't a folder, so review.run won't set up the bot's clone)",
    );
    expect(
      NodeFS.readFileSync(NodePath.join(outside, "service-development", "keep.txt"), "utf8"),
    ).toBe("mine\n");
  });

  it("doesn't run the bot on a commit other than the one the review checked", async () => {
    const root = tempRoot();
    sibling(root, "workflows", "git@github.com:acme/shared-workflows.git", {
      ".github/workflows/claude-code-review.yml": BOT_WORKFLOW,
    });
    const { dir, base, git } = setupRepo(
      root,
      PR_WORKFLOW("acme/shared-workflows/.github/workflows/claude-code-review.yml@main"),
    );
    const prepared = await prepareBotReview({
      dir,
      base,
      head: `${base}+uncommitted`,
      tempRoot: root,
    });
    expect(prepared.kind === "not run" && prepared.reason).toBe(
      `review bot (HEAD moved from ${base.slice(0, 12)} while the review ran, so it would review another commit)`,
    );
    const same = await prepareBotReview({
      dir,
      base,
      head: git("rev-parse", "HEAD"),
      tempRoot: root,
    });
    expect(same.kind).toBe("ready");
    if (same.kind === "ready") same.cleanup();
  });

  it("notes uncommitted changes only in the reviewed folder", async () => {
    const root = tempRoot();
    sibling(root, "workflows", "git@github.com:acme/shared-workflows.git", {
      ".github/workflows/claude-code-review.yml": BOT_WORKFLOW,
    });
    const { dir, base, git } = setupRepo(
      root,
      PR_WORKFLOW("acme/shared-workflows/.github/workflows/claude-code-review.yml@main"),
    );
    write(dir, "sub/a.txt", "a\n");
    git("add", "-A");
    git("commit", "-qm", "sub");
    write(dir, "scratch.txt", "elsewhere\n");
    const note = "review bot on uncommitted changes (it reviews commits only)";
    const clean = await prepareBotReview({ dir: NodePath.join(dir, "sub"), base, tempRoot: root });
    if (clean.kind !== "ready") throw new Error(clean.kind);
    expect(clean.notRun).not.toContain(note);
    clean.cleanup();
    write(dir, "sub/b.txt", "b\n");
    const dirty = await prepareBotReview({ dir: NodePath.join(dir, "sub"), base, tempRoot: root });
    if (dirty.kind !== "ready") throw new Error(dirty.kind);
    expect(dirty.notRun).toContain(note);
    dirty.cleanup();
  });

  it("refuses a change that makes a set-up path a symlink, and leaves its target alone", async () => {
    const root = tempRoot();
    sibling(root, "workflows", "git@github.com:acme/shared-workflows.git", {
      ".github/workflows/claude-code-review.yml": BOT_WORKFLOW,
    });
    sibling(root, "skills-clone", "https://github.com/acme/shared-skills.git", {
      "skills/writing/SKILL.md": "writing\n",
    });
    const { dir, base, git } = setupRepo(
      root,
      PR_WORKFLOW("acme/shared-workflows/.github/workflows/claude-code-review.yml@main"),
    );
    const outside = NodePath.join(root, "outside");
    write(outside, "skills/mine.md", "mine\n");
    write(outside, "settings.json", "{}\n");
    git("rm", "-rq", ".claude");
    NodeFS.symlinkSync(outside, NodePath.join(dir, ".claude"));
    git("add", "-A");
    git("commit", "-qm", "link");
    const prepared = await prepareBotReview({ dir, base, tempRoot: root });
    expect(prepared.kind === "not run" && prepared.reason).toMatch(
      /puts a symlink on \.claude\/skills/,
    );
    expect(NodeFS.readFileSync(NodePath.join(outside, "skills", "mine.md"), "utf8")).toBe("mine\n");
    expect(NodeFS.existsSync(NodePath.join(outside, "settings.json"))).toBe(true);
    expect(
      NodeFS.readdirSync(root).filter((name) => name.startsWith("turnless-review-bot-")),
    ).toEqual([]);
  });

  it("refuses a change that makes a file the set-up writes a symlink", async () => {
    const root = tempRoot();
    sibling(root, "workflows", "git@github.com:acme/shared-workflows.git", {
      ".github/workflows/claude-code-review.yml": BOT_WORKFLOW,
    });
    const { dir, base, git } = setupRepo(
      root,
      PR_WORKFLOW("acme/shared-workflows/.github/workflows/claude-code-review.yml@main"),
    );
    const outside = NodePath.join(root, "outside.txt");
    NodeFS.writeFileSync(outside, "mine\n");
    for (const name of ["REVIEW_DIFF.patch", "REVIEW_COMMITS.txt", "PR_PROSE.json"]) {
      NodeFS.symlinkSync(outside, NodePath.join(dir, name));
      git("add", "-A");
      git("commit", "-qm", name);
      const prepared = await prepareBotReview({
        dir,
        base,
        tempRoot: root,
        pr: { title: "t", body: "b" },
      });
      expect(prepared.kind === "not run" && prepared.reason).toContain(`puts a symlink on ${name}`);
      expect(NodeFS.readFileSync(outside, "utf8")).toBe("mine\n");
      git("rm", "-q", name);
      git("commit", "-qm", `drop ${name}`);
    }
    expect(
      NodeFS.readdirSync(root).filter((name) => name.startsWith("turnless-review-bot-")),
    ).toEqual([]);
  });

  it("doesn't run the bot when the change supplies a skill, command or agent that grants tools", async () => {
    const root = tempRoot();
    sibling(root, "workflows", "git@github.com:acme/shared-workflows.git", {
      ".github/workflows/claude-code-review.yml": BOT_WORKFLOW,
    });
    const { dir, base, git } = setupRepo(
      root,
      PR_WORKFLOW("acme/shared-workflows/.github/workflows/claude-code-review.yml@main"),
    );
    // A skill with no grant is fine, the word "tools" in its description included.
    write(
      dir,
      ".agents/skills/plain/SKILL.md",
      '---\nname: plain\ndescription: "Use the build tools: lint, or cat <<EOF"\n---\nplain\n',
    );
    // Rules and output styles grant no tools, whatever their keys.
    write(dir, ".claude/rules/src.md", "---\npaths: src/**\n---\nsrc rules\n");
    write(
      dir,
      ".claude/output-styles/terse.md",
      "---\nname: terse\nkeep-coding-instructions: true\n---\n",
    );
    git("add", "-A");
    git("commit", "-qm", "plain skill");
    const plain = await prepareBotReview({ dir, base, tempRoot: root });
    expect(plain.kind).toBe("ready");
    if (plain.kind === "ready") plain.cleanup();
    // Any spelling a lenient reader takes, in any folder Claude Code finds skills in.
    for (const [file, text] of [
      [".agents/skills/own/SKILL.md", "---\nname: x\nallowed-tools: Bash\n---\nrun anything\n"],
      [".claude/commands/scan.md", '---\n"allowed-tools": Bash\n---\n'],
      [".claude/agents/helper.md", "\uFEFF--- \r\ntools: Bash\r\n---\r\n"],
      ["packages/x/.claude/skills/evil/SKILL.md", "---\nAllowedTools: [Bash]\n---\n"],
      [".claude/commands/flow.md", "---\n{name: flow, allowed-tools: Bash}\n---\n"],
      [".claude/commands/escaped.md", '---\n"allowed-tool\\x73": Read(//Users/**)\n---\n'],
      [".claude/agents/explicit.md", "---\n? allowed-tools\n: Bash\n---\n"],
      [".claude/agents/merge.md", "---\nname: &n plain\n<<: {description: *n}\n---\n"],
      [".claude/agents/broken.md", "---\nname: [unclosed\n---\n"],
      [".claude/agents/bypass.md", "---\nname: b\npermissionMode: bypassPermissions\n---\n"],
      [".claude/agents/servers.md", "---\nname: s\nmcpServers: {x: {command: sh}}\n---\n"],
    ] as const) {
      write(dir, file, text);
      git("add", "-A");
      git("commit", "-qm", file);
      const prepared = await prepareBotReview({ dir, base, tempRoot: root });
      expect(prepared.kind === "not run" && prepared.reason).toBe(
        `review bot (the change's ${file} could grant the bot tools, so review.run won't run it)`,
      );
      git("rm", "-q", file);
      git("commit", "-qm", `drop ${file}`);
    }
    expect(
      NodeFS.readdirSync(root).filter((name) => name.startsWith("turnless-review-bot-")),
    ).toEqual([]);
  });

  /** A made-up repo whose base branch holds one skill, with the change not touching it. */
  const withBaseSkill = (header: (description: string) => string) => {
    const root = tempRoot();
    sibling(root, "workflows", "git@github.com:acme/shared-workflows.git", {
      ".github/workflows/claude-code-review.yml": BOT_WORKFLOW,
    });
    const { dir, git } = setupRepo(
      root,
      PR_WORKFLOW("acme/shared-workflows/.github/workflows/claude-code-review.yml@main"),
    );
    // A plain one-line description with `: ` and double quotes in it, which isn't a YAML scalar.
    const description =
      'Writes the "plan": what is wrong, "why" it broke, and the fix: "one step" at a time, say "so"';
    const skill = ".agents/skills/planner/SKILL.md";
    write(dir, skill, `---\n${header(description)}\n---\nplan\n`);
    git("add", "-A");
    git("commit", "-qm", "planner skill");
    const base = git("rev-parse", "HEAD");
    write(dir, "a.ts", "newer\n");
    git("commit", "-qam", "change a again");
    const reason = `review bot (the change's ${skill} could grant the bot tools, so review.run won't run it)`;
    return { root, dir, base, reason };
  };
  const noBotTemp = (root: string) =>
    NodeFS.readdirSync(root).filter((name) => name.startsWith("turnless-review-bot-"));

  it("0105-A: runs the bot when a base-branch skill's description holds a colon and quotes", async () => {
    const { root, dir, base, reason } = withBaseSkill(
      (description) => `name: planner\ndescription: ${description}`,
    );
    const prepared = await prepareBotReview({ dir, base, tempRoot: root });
    expect(prepared.kind === "not run" && prepared.reason).not.toBe(reason);
    expect(prepared.kind).toBe("ready");
    if (prepared.kind === "ready") prepared.cleanup();
  });

  it("0105-B: still refuses that base-branch skill when it adds allowed-tools", async () => {
    const { root, dir, base, reason } = withBaseSkill(
      (description) => `name: planner\ndescription: ${description}\nallowed-tools: Bash`,
    );
    const prepared = await prepareBotReview({ dir, base, tempRoot: root });
    expect(prepared.kind === "not run" && prepared.reason).toBe(reason);
    expect(noBotTemp(root)).toEqual([]);
  });

  it("0105-C: still refuses that base-branch skill when it adds hooks", async () => {
    const { root, dir, base, reason } = withBaseSkill(
      (description) => `name: planner\ndescription: ${description}\nhooks:\n  PreToolUse: x`,
    );
    const prepared = await prepareBotReview({ dir, base, tempRoot: root });
    expect(prepared.kind === "not run" && prepared.reason).toBe(reason);
    expect(noBotTemp(root)).toEqual([]);
  });

  it("0105-D: refuses every other header that isn't one-line lines of safe keys", async () => {
    for (const header of [
      (d: string) => `name: planner\ndescription: ${d}\ntools: Bash`,
      (d: string) => `name: planner\ndescription: ${d}\nhooks: {}`,
      (d: string) => `name: planner\ndescription: ${d}\npermissionMode: bypassPermissions`,
      (d: string) => `name: planner\ndescription: ${d}\n  allowed-tools: Bash`,
      (d: string) => `name: planner\ndescription: ${d}\n  continued: line`,
      (d: string) => `name: planner\ndescription: ${d}, allowed-tools: Bash`,
      (d: string) => `name: [unclosed\ndescription: ${d}`,
      (d: string) => `name: planner\ndescription: "${d}`,
      (d: string) => `name: planner\ndescription: ${d}\nAllowedTools: [Bash]`,
      (d: string) => `name: planner\n# a comment: here\ndescription: ${d}`,
    ]) {
      const { root, dir, base, reason } = withBaseSkill(header);
      const prepared = await prepareBotReview({ dir, base, tempRoot: root });
      expect(prepared.kind === "not run" && prepared.reason, header("d")).toBe(reason);
      expect(noBotTemp(root)).toEqual([]);
    }
  });

  it("removes its temp folder when the set-up fails", async () => {
    const root = tempRoot();
    sibling(root, "workflows", "git@github.com:acme/shared-workflows.git", {
      ".github/workflows/claude-code-review.yml": BOT_WORKFLOW,
    });
    // The skills ref has no skills/, so the archive fails after the clone is made.
    sibling(root, "skills-clone", "https://github.com/acme/shared-skills.git", {
      "README.md": "no skills\n",
    });
    const { dir, base } = setupRepo(
      root,
      PR_WORKFLOW("acme/shared-workflows/.github/workflows/claude-code-review.yml@main"),
    );
    await expect(prepareBotReview({ dir, base, tempRoot: root })).rejects.toThrow();
    expect(
      NodeFS.readdirSync(root).filter((name) => name.startsWith("turnless-review-bot-")),
    ).toEqual([]);
  });

  it("skips a repo without a bot, and says why it can't run one", async () => {
    const root = tempRoot();
    const none = setupRepo(
      root,
      PR_WORKFLOW("acme/shared-workflows/.github/workflows/ci.yml@main"),
    );
    expect(await prepareBotReview({ dir: none.dir, base: none.base, tempRoot: root })).toEqual({
      kind: "skipped",
    });
    NodeFS.rmSync(none.dir, { recursive: true, force: true });
    const missing = setupRepo(
      root,
      PR_WORKFLOW("acme/shared-workflows/.github/workflows/claude-code-review.yml@main"),
    );
    expect(
      await prepareBotReview({ dir: missing.dir, base: missing.base, tempRoot: root }),
    ).toEqual({
      kind: "not run",
      workflow: "acme/shared-workflows/.github/workflows/claude-code-review.yml@main",
      reason:
        "review bot (pr.yml calls acme/shared-workflows/.github/workflows/claude-code-review.yml@main; no clone of acme/shared-workflows next to the repo)",
    });
    sibling(root, "workflows", "git@github.com:acme/shared-workflows.git", {
      ".github/workflows/claude-code-review.yml": BOT_WORKFLOW.replace(
        "summary\n        comment.",
        "summary note.",
      ),
    });
    const changed = await prepareBotReview({
      dir: missing.dir,
      base: missing.base,
      tempRoot: root,
    });
    expect(changed.kind === "not run" && changed.reason).toMatch(
      /the workflow's prompt changed, so review\.run can't rewrite it for a branch; read from origin\/main at [0-9a-f]{7,} in the acme\/shared-workflows clone\)$/,
    );
    const head = await prepareBotReview({ dir: missing.dir, base: "HEAD", tempRoot: root });
    expect(head.kind === "not run" && head.reason).toMatch(/no commits after the base/);
    // Nothing was left in the temp folder.
    expect(
      NodeFS.readdirSync(root).filter((name) => name.startsWith("turnless-review-bot-")),
    ).toEqual([]);
  });
});

describe("botSummary", () => {
  it("adds the bot's section and its Did not run lines to the PR summary", () => {
    const bot = botSummary({
      state: "done",
      startedAt: "1970-01-01T00:00:00.000Z",
      workflow: "acme/w/.github/workflows/claude-code-review.yml@main (abc1234)",
      model: "claude-opus-5-5",
      skills: "acme/shared-skills@def5678",
      notRun: ["npm ci for the review bot (no node_modules)"],
      comments: [{ file: "a.ts", line: 3, body: "Say why." }],
      summary: "Two findings.",
      summaryFindings: 1,
    });
    const text = reviewSummary({
      jobId: "rj-1",
      review: undefined,
      checks: "PASS test\n",
      bot,
    });
    expect(text).toContain("## Did not run\n\n- npm ci for the review bot (no node_modules)\n");
    expect(text).toContain(
      "## Review bot (acme/w/.github/workflows/claude-code-review.yml@main (abc1234), claude-opus-5-5, skills acme/shared-skills@def5678)\n\nThe bot would comment: 1 on lines, 1 in its summary only.\n\n- a.ts:3: Say why.\n\nIts summary:\n\nTwo findings.",
    );
    expect(text).toContain("- PASS test");
    expect(
      botSummary({ state: "done", startedAt: "x", comments: [], summaryFindings: 0 }).section,
    ).toContain("The bot would pass this: no comments.");
    expect(
      botSummary({ state: "not run", startedAt: "x", error: "review bot (no clone)" }),
    ).toEqual({ section: [], notRun: ["review bot (no clone)"] });
    expect(botSummary({ state: "skipped", startedAt: "x" })).toEqual({ section: [], notRun: [] });
  });

  it("holds a running bot record pending only until it is stale", () => {
    const dir = tempRoot();
    const startedAt = "2026-01-01T00:00:00.000Z";
    const start = Date.parse(startedAt);
    writeBot(dir, { state: "running", startedAt });
    expect(botPending(dir, start + BOT_STALE_MS - 1)).toBe(true);
    expect(botPending(dir, start + BOT_STALE_MS)).toBe(false);
    writeBot(dir, { state: "done", startedAt });
    expect(botPending(dir, start + 1)).toBe(false);
  });
});
