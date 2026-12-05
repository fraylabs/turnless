// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  calledWorkflows,
  evaluate,
  fill,
  reviewServices,
  splitOptions,
  throwaway,
  workflowServices,
} from "./ReviewServices.ts";

const temps: Array<string> = [];
const temp = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-services-"));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const git = (dir: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });

const context = {
  inputs: { "sql-server": true, name: "x" },
  secret: (name: string) => `S-${name}`,
};

// The shape of the Northwind shared workflow: an image behind an input, readiness and the tests'
// password in a step that writes $GITHUB_ENV, and schema steps review.run doesn't run.
const SHARED = `
name: Test and lint
on:
  workflow_call:
    inputs:
      sql-server:
        type: boolean
        default: false
      coverage-threshold:
        type: number
        default: 90
jobs:
  test-and-lint:
    runs-on: ubuntu-latest
    services:
      sql-server:
        image: \${{ inputs.sql-server && 'mcr.microsoft.com/mssql/server:2019-latest' || '' }}
        env:
          ACCEPT_EULA: "Y"
          MSSQL_SA_PASSWORD: Ci-pass-2019
        ports:
          - 1433:1433
    env:
      NODE_AUTH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
    steps:
      - uses: actions/checkout@v4
      - name: Install dependencies
        run: npm ci
      - name: Lint
        run: npm run lint
      - name: Audit the dependencies
        run: npm audit --audit-level=high
      - name: Wait for SQL Server
        if: inputs.sql-server
        run: |
          for _ in $(seq 60); do
            if docker exec "$CONTAINER" /opt/mssql-tools18/bin/sqlcmd -C \\
              -S localhost -U sa -P Ci-pass-2019 -Q "SELECT 1" > /dev/null 2>&1; then
              echo "SQL_SERVER_TEST_PASSWORD=Ci-pass-2019" >> "$GITHUB_ENV" # gitleaks:allow
              exit 0
            fi
            sleep 2
          done
          echo "::error::SQL Server did not accept connections within two minutes."
          exit 1
      - name: Seed the database
        if: inputs.sql-server
        run: |
          docker exec "$CONTAINER" sqlcmd -Q "CREATE DATABASE app"
          echo "DB_NAME=app" >> "$GITHUB_ENV"
      - name: Test with coverage
        env:
          THRESHOLD: \${{ inputs.coverage-threshold }}
        run: |
          threshold="{\\"global\\":{\\"lines\\":$THRESHOLD}}"
          npm run test:ci -- --coverage --coverageThreshold="$threshold"
      - name: Check the build left nothing to commit
        run: git diff --exit-code
      - name: Find whether the repository owns a schema
        id: schema
        if: inputs.sql-server
        run: echo "owned=$(node -p 'require("./package.json").scripts?.["db:migrate"] !== undefined')" >> "$GITHUB_OUTPUT"
      - name: Create the database
        if: inputs.sql-server && steps.schema.outputs.owned == 'true'
        env:
          CONTAINER: \${{ job.services.sql-server.id }}
        run: docker exec -i "$CONTAINER" sqlcmd -Q "CREATE DATABASE x"
      - name: Apply the migrations
        if: inputs.sql-server && steps.schema.outputs.owned == 'true'
        env:
          DATABASE_NAME: x
        run: npm run db:migrate
      - name: Verify the generated database types
        if: inputs.sql-server && steps.schema.outputs.owned == 'true'
        run: npm run db:types -- --verify
      - name: Only without SQL Server
        if: \${{ !inputs.sql-server }}
        run: echo none
`;

const CALLER = `
name: PR
on:
  pull_request:
jobs:
  test-and-lint:
    uses: acme/shared-workflows/.github/workflows/test-and-lint.yml@main
    with:
      sql-server: true
`;

const CHECKS = ["npm ci", "npm run lint", "npm run test:ci"];

describe("evaluate", () => {
  it("reads inputs, secrets and literals with GitHub's && and || values", () => {
    expect(evaluate("inputs.sql-server && 'img' || ''", context)).toBe("img");
    expect(evaluate("!inputs.sql-server && 'img' || ''", context)).toBe("");
    expect(evaluate("inputs.missing || 'fallback'", context)).toBe("fallback");
    expect(evaluate("inputs.constructor || 'none'", context)).toBe("none");
    expect(evaluate("inputs.name == 'X'", context)).toBe(true);
    expect(evaluate("(inputs.name != 'x') || 3", context)).toBe(3);
    expect(evaluate("secrets.TOKEN", context)).toBe("S-TOKEN");
    expect(evaluate("'it''s'", context)).toBe("it's");
  });

  it("refuses what it can't know instead of guessing", () => {
    for (const text of [
      "github.repository",
      "steps.schema.outputs.owned == 'true'",
      "hashFiles('**/package-lock.json')",
      "fromJSON('not json')",
      "format('{1}', 'a')",
      "inputs.name &&",
      "matrix.node",
    ])
      expect(() => evaluate(text, context), text).toThrow();
  });

  it("knows GitHub's functions and the pull request's github values", () => {
    const pr = {
      ...context,
      inputs: { "pipeline-type": "nodejs22" },
      github: {
        event_name: "pull_request",
        repository: "mplus-rom/qflytrg-sample-service",
        repository_owner: "mplus-rom",
      },
    };
    expect(
      evaluate(`contains(fromJSON('["nodejs20","nodejs22"]'), inputs.pipeline-type)`, pr),
    ).toBe(true);
    expect(
      evaluate(`contains(fromJSON('["java11","java17","java21"]'), inputs.pipeline-type)`, pr),
    ).toBe(false);
    expect(
      evaluate(
        "startsWith(github.repository, format('{0}/qflytrg-', github.repository_owner))",
        pr,
      ),
    ).toBe(true);
    expect(evaluate("github.event_name == 'pull_request'", pr)).toBe(true);
    expect(evaluate("contains('Hello', 'ELL') && endsWith('a.yml', '.YML')", pr)).toBe(true);
    expect(evaluate("format('{{{0}}}', 1)", pr)).toBe("{1}");
    expect(evaluate("join(fromJSON('[1,2]'), '-')", pr)).toBe("1-2");
    expect(fill("${{ toJSON(fromJSON('[1]')) }}", pr)).toBe("[\n  1\n]");
    expect(() => evaluate("github.sha", pr)).toThrow();
  });

  it("stops && and || at the side that decides, as GitHub does", () => {
    // The right side is still read, so a broken expression is still refused.
    expect(evaluate("false && steps.schema.outputs.owned == 'true'", context)).toBe(false);
    expect(evaluate("inputs.name || matrix.node", context)).toBe("x");
    expect(evaluate("!inputs.sql-server && matrix.node || 'kept'", context)).toBe("kept");
    expect(() => evaluate("true && steps.schema.outputs.owned", context)).toThrow();
    expect(() => evaluate("false && (", context)).toThrow();
  });

  it("fills a value's expressions, keeping one whole expression's type", () => {
    expect(fill("${{ inputs.sql-server }}", context)).toBe(true);
    expect(fill("Server=${{ inputs.name }};Port=1", context)).toBe("Server=x;Port=1");
    expect(fill("${{ inputs.name }}/mssql:${{ inputs.name }}", context)).toBe("x/mssql:x");
    expect(fill(1433, context)).toBe(1433);
    expect(() => fill("${{ github.sha }}", context)).toThrow();
  });
});

describe("splitOptions", () => {
  it("splits docker options on spaces outside quotes", () => {
    expect(splitOptions(`--health-cmd "pg_isready -U x" --health-interval 10s --name=''`)).toEqual([
      "--health-cmd",
      "pg_isready -U x",
      "--health-interval",
      "10s",
      "--name=",
    ]);
  });
});

describe("workflowServices", () => {
  it("follows a reusable workflow with its inputs: services, env and steps not run", () => {
    const calls: Array<string> = [];
    const result = workflowServices(
      {
        files: [{ name: "pr.yml", text: CALLER }],
        called: (owner, repo, path, ref) => {
          calls.push(`${owner}/${repo}/${path}@${ref}`);
          return SHARED;
        },
      },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(calls).toEqual(["acme/shared-workflows/.github/workflows/test-and-lint.yml@main"]);
    expect(result.services).toEqual([
      {
        name: "sql-server",
        image: "mcr.microsoft.com/mssql/server:2019-latest",
        env: { ACCEPT_EULA: "Y", MSSQL_SA_PASSWORD: "Ci-pass-2019" },
        ports: ["1433:1433"],
        options: [],
      },
    ]);
    expect(result.env).toEqual({
      NODE_AUTH_TOKEN: "S-GITHUB_TOKEN",
      SQL_SERVER_TEST_PASSWORD: "Ci-pass-2019",
      DB_NAME: "app",
    });
    // npm ci and lint are the checks; the wait that exports env is replaced by review.run's own
    // wait, but a step that also writes still did not run; a false `if:` never runs in CI
    // either, nor do the schema steps without `db:migrate`. The tree check needs a build to
    // be review.run's, and there is none.
    expect(result.notRun).toEqual([
      "workflow step 'Seed the database' (review.run runs only the package scripts)",
      "workflow step 'Check the build left nothing to commit' (review.run runs only the package scripts)",
    ]);
    // The audit runs as CI's step does, and the test run with its coverage threshold takes the
    // place of the plain test:ci check.
    expect(result.checks).toEqual([
      { name: "audit (npm audit)", run: "set -e\nnpm audit --audit-level=high" },
      {
        name: "test with coverage (test:ci)",
        run:
          "set -e\nexport THRESHOLD='90'\n" +
          'threshold="{\\"global\\":{\\"lines\\":$THRESHOLD}}"\n' +
          'npm run test:ci -- --coverage --coverageThreshold="$threshold"\n',
        replaces: "npm run test:ci",
      },
    ]);
  });

  it("runs CI's schema steps as one check when package.json has db:migrate", () => {
    const source = { files: [{ name: "pr.yml", text: CALLER }], called: () => SHARED };
    const result = workflowServices(
      source,
      CHECKS,
      (name) => `S-${name}`,
      undefined,
      ["test:ci", "db:migrate", "db:types"],
      true,
    );
    // The database is created in review.run's own SQL Server container.
    expect(result.checks?.at(-1)).toEqual({
      name: "schema (create the database, migrations, database types)",
      run:
        'set -e\n(\nset -e\nexport CONTAINER=\'review-svc-0\'\ndocker exec -i "$CONTAINER" sqlcmd -Q "CREATE DATABASE x"\n)' +
        "\n(\nset -e\nexport DATABASE_NAME='x'\nnpm run db:migrate\n)" +
        "\n(\nset -e\nnpm run db:types -- --verify\n)",
    });
    // A step's failing line stops the whole check, not just that step: here every `export`.
    const ran = NodeChildProcess.spawnSync(
      "bash",
      [
        "-c",
        `export() { return 6; }\ndocker() { echo created; }\nnpm() { echo ran; }\n${result.checks!.at(-1)!.run}`,
      ],
      { encoding: "utf8" },
    );
    expect([ran.status, ran.stdout]).toEqual([6, ""]);
    // With a build check, review.run's own tree check is CI's.
    expect(result.notRun).toEqual([
      "workflow step 'Seed the database' (review.run runs only the package scripts)",
    ]);
    // Without SQL Server CI skips the schema steps, db:migrate or not.
    const none = workflowServices(
      {
        ...source,
        files: [{ name: "pr.yml", text: CALLER.replace("sql-server: true", "sql-server: false") }],
      },
      CHECKS,
      (name) => `S-${name}`,
      undefined,
      ["db:migrate"],
    );
    expect(none.checks?.map((check) => check.name)).toEqual([
      "audit (npm audit)",
      "test with coverage (test:ci)",
    ]);
    // A schema step review.run can't run leaves the schema listed, never run in part.
    const odd = workflowServices(
      {
        ...source,
        called: () => SHARED.replace("DATABASE_NAME: x", "DATABASE_NAME: ${{ matrix.db }}"),
      },
      CHECKS,
      (name) => `S-${name}`,
      undefined,
      ["db:migrate"],
    );
    expect(odd.checks?.map((check) => check.name)).toEqual([
      "audit (npm audit)",
      "test with coverage (test:ci)",
    ]);
    expect(odd.notRun).toContain(
      "workflow step 'Apply the migrations' (its if:, shell, folder, env or script is something review.run can't run)",
    );
  });

  it("reads qflytrg's Boolean(...) find step and runs its schema steps as CI writes them", () => {
    const shared = SHARED.replace(
      `node -p 'require("./package.json").scripts?.["db:migrate"] !== undefined'`,
      `node -p 'Boolean(require("./package.json").scripts?.["db:migrate"])'`,
    )
      .replace(
        '        run: docker exec -i "$CONTAINER" sqlcmd -Q "CREATE DATABASE x"\n',
        [
          "        run: |",
          '          docker exec -i "$CONTAINER" /opt/mssql-tools18/bin/sqlcmd -C -b \\',
          "            -S localhost -U sa -P Ci-pass-2019 <<'SQL'",
          "          CREATE DATABASE x COLLATE Latin1_General_100_CI_AS_SC_UTF8;",
          "          GO",
          "          SQL",
          "",
        ].join("\n"),
      )
      .replace(
        "          DATABASE_NAME: x\n",
        "          DATABASE_HOST: localhost\n          DATABASE_NAME: x\n          DATABASE_PASSWORD: Ci-pass-2019\n",
      )
      .replace(
        "        run: npm run db:types -- --verify",
        "        env:\n          DATABASE_URL: Server=localhost,1433;Database=x;User Id=sa;Password=Ci-pass-2019\n        run: npm run db:types -- --verify",
      );
    expect(shared).toContain("Boolean(require");
    expect(shared).toContain("<<'SQL'");
    expect(shared).toContain("DATABASE_URL");
    const result = workflowServices(
      { files: [{ name: "pr.yml", text: CALLER }], called: () => shared },
      CHECKS,
      (name) => `S-${name}`,
      undefined,
      ["test:ci", "db:migrate", "db:types"],
      true,
    );
    const schema = result.checks?.find((check) =>
      check.name.startsWith("schema (create the database"),
    );
    expect(schema).toBeDefined();
    expect(result.notRun.join("\n")).not.toContain("Find whether the repository owns a schema");
    // Run with stand-ins: the SQL reaches sqlcmd in review.run's container, each step its env.
    const ran = NodeChildProcess.spawnSync(
      "bash",
      [
        "-c",
        `docker() { echo "docker $*"; cat; }\nnpm() { echo "npm $* $DATABASE_HOST $DATABASE_PASSWORD $DATABASE_URL"; }\n${schema!.run}`,
      ],
      { encoding: "utf8" },
    );
    expect(ran.status).toBe(0);
    expect(ran.stdout).toBe(
      [
        "docker exec -i review-svc-0 /opt/mssql-tools18/bin/sqlcmd -C -b -S localhost -U sa -P Ci-pass-2019",
        "CREATE DATABASE x COLLATE Latin1_General_100_CI_AS_SC_UTF8;",
        "GO",
        "npm run db:migrate localhost Ci-pass-2019 ",
        "npm run db:types -- --verify   Server=localhost,1433;Database=x;User Id=sa;Password=Ci-pass-2019",
        "",
      ].join("\n"),
    );
  });

  it("leaves out the steps review.run covers or that only set values: tree, scanners, setup", () => {
    const shared = `
on:
  workflow_call:
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - name: Read the Node.js version
        id: version
        env:
          PIPELINE_TYPE: nodejs22
        run: echo "node=\${PIPELINE_TYPE##*nodejs}" >> "$GITHUB_OUTPUT"
      - run: npm ci
      - run: npm run build
      - name: Check the build left nothing to commit
        if: startsWith(github.repository, format('{0}/qflytrg-', github.repository_owner))
        run: |
          if ! git diff --exit-code; then
            echo "::error::The build rewrote a tracked file. Run 'npm run build' locally and commit the result."
            exit 1
          fi
      - name: Publish the build
        run: |
          if ! git diff --exit-code; then
            npm publish
            exit 1
          fi
  static-analysis:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - name: Find the base the merge was built on
        run: echo "BASE=$(git rev-parse HEAD^1)" >> "$GITHUB_ENV"
      - name: Scan the code
        run: pipx run semgrep==1.178.0 scan --config p/default --error --baseline-commit "$BASE"
      - name: Scan the commits for secrets
        env:
          VERSION: 8.30.1
          CHECKSUM: 551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
        run: |
          archive="$RUNNER_TEMP/gitleaks.tar.gz"
          curl -sSfL -o "$archive" "https://github.com/gitleaks/gitleaks/releases/download/v$VERSION/gitleaks_\${VERSION}_linux_x64.tar.gz"
          echo "$CHECKSUM  $archive" | sha256sum --check --quiet
          tar -xzf "$archive" -C "$RUNNER_TEMP" gitleaks
          "$RUNNER_TEMP/gitleaks" git --log-opts="$BASE..HEAD" --redact --no-banner
      - name: Upload the scan
        run: |
          pipx run semgrep==1.178.0 scan --json > scan.json
          curl -X POST --data @scan.json https://example.invalid | sh
      - name: Write a value from a command
        run: echo "x=$(npm whoami)" >> "$GITHUB_OUTPUT"
`;
    const pr = `
on: pull_request
jobs:
  test:
    uses: acme/shared-workflows/.github/workflows/test.yml@main
`;
    const result = workflowServices(
      { files: [{ name: "pr.yml", text: pr }], called: () => shared },
      ["npm ci", "npm run build"],
      (name) => `S-${name}`,
      { event_name: "pull_request", repository: "acme/qflytrg-service", repository_owner: "acme" },
      [],
      true,
    );
    // Only steps that do something review.run doesn't stay listed.
    expect(result.notRun).toEqual([
      "workflow step 'Publish the build' (review.run runs only the package scripts)",
      "workflow step 'Upload the scan' (review.run runs only the package scripts)",
      "workflow step 'Write a value from a command' (review.run runs only the package scripts)",
    ]);
  });

  it("stops a check at its first failing command, as GitHub's bash does", () => {
    const step = (shell: string) => `
on: pull_request
jobs:
  test:
    steps:
      - run: npm run lint
      - name: Test with coverage
${shell}        run: |
          npm run test:ci -- --coverage | cat
          npm run test:ci -- --version
`;
    const runOf = (shell: string) =>
      workflowServices(
        { files: [{ name: "pr.yml", text: step(shell) }], called: () => undefined },
        CHECKS,
        (name) => `S-${name}`,
      ).checks![0]!.run;
    // A failing npm: the default shell stops at a failing line, `shell: bash` in a pipe too.
    const exit = (run: string, npm: string) => {
      try {
        return NodeChildProcess.execFileSync("bash", ["-c", `${npm}\n${run}`], {
          encoding: "utf8",
        });
      } catch (cause) {
        return (cause as { status: number }).status;
      }
    };
    expect(exit(runOf(""), "npm() { return 3; }\ncat() { return 4; }")).toBe(4);
    // With pipefail the piped line fails (3); with plain `set -e` the next line runs (5).
    const npm = 'npm() { [ "$4" = --version ] && return 5; return 3; }';
    const bash = runOf("        shell: bash\n");
    expect(exit(bash, npm)).toBe(3);
    expect(exit(bash.replace("set -eo pipefail", "set -e"), npm)).toBe(5);
    expect(exit(runOf("        shell: bash\n"), "npm() { echo ran; }")).toBe("ran\nran\n");
  });

  it("gives a check throwaway runner files, and leaves out a step needing other runner values", () => {
    const text = (line: string) => `
on: pull_request
jobs:
  test:
    steps:
      - run: npm run lint
      - name: Test with coverage
        run: |
          npm run test:ci -- --coverage
          ${line}
`;
    const result = (line: string) =>
      workflowServices(
        { files: [{ name: "pr.yml", text: text(line) }], called: () => undefined },
        CHECKS,
        (name) => `S-${name}`,
      );
    const runOf = (line: string) => result(line).checks?.[0]?.run;
    const summary = runOf('npm run test:ci -- --version >> "$GITHUB_STEP_SUMMARY"')!;
    expect(summary.split("\n").slice(0, 2)).toEqual([
      "set -e",
      'export GITHUB_STEP_SUMMARY="$(mktemp)"',
    ]);
    // Without the throwaway file the redirect fails on Boat, so a passing step would FAIL.
    const ran = NodeChildProcess.spawnSync("bash", ["-c", `npm() { :; }\n${summary}`], {
      encoding: "utf8",
    });
    expect(ran.status).toBe(0);
    // A coverage step that needs another runner value is listed, not taken for the plain check.
    const workspace = result('npm run test:ci -- --outputFile="$GITHUB_WORKSPACE/c.json"');
    expect(workspace.checks).toBeUndefined();
    expect(workspace.notRun).toEqual([
      "workflow step 'Test with coverage' (its if:, shell, folder, env or script is something review.run can't run)",
    ]);
  });

  it("takes a coverage step that also uploads as a step, not the coverage check", () => {
    const text = (run: string) => `
on: pull_request
jobs:
  test:
    steps:
      - run: npm run lint
      - name: Test with coverage
        run: |
${run
  .split("\n")
  .map((line) => `          ${line}`)
  .join("\n")}
`;
    const checks = (run: string) =>
      workflowServices(
        { files: [{ name: "pr.yml", text: text(run) }], called: () => undefined },
        CHECKS,
        (name) => `S-${name}`,
      );
    const upload = checks("npm run test:ci -- --coverage\nnpx codecov -t token");
    expect(upload.checks).toBeUndefined();
    expect(upload.notRun).toEqual([
      "workflow step 'Test with coverage' (review.run runs only the package scripts)",
    ]);
    // --coverage on another command, or a substitution in an assignment, is not the test's;
    // nor is a test run that pipes into an upload or starts another command.
    for (const run of [
      "npm run test:ci -- --coverage | npx codecov",
      "npm run test:ci -- --coverage & ./deploy.sh",
      "npm run test:ci -- --coverage --t=$(./fetch-threshold)",
      "npm run test:ci\nnpx other --coverage",
      "x=$(curl -s example.invalid)\nnpm run test:ci -- --coverage",
      "npm run test:ci -- --coverage ${{ inputs.flags }}",
      'x="${{ inputs.cmd }}"\nnpm run test:ci -- --coverage',
      "export X=1\nnpm run test:ci -- --coverage",
      "npm test -- --coverage",
    ]) {
      const result = checks(run);
      expect(result.checks).toBeUndefined();
      expect(result.notRun).toEqual([
        "workflow step 'Test with coverage' (review.run runs only the package scripts)",
      ]);
    }
    // A variable assignment before the test run is part of it, as in qflytrg's step.
    expect(
      checks(
        'threshold="{\\"lines\\":90}"\nnpm run test:ci -- --coverage --t="$threshold"',
      ).checks?.map((check) => check.name),
    ).toEqual(["test with coverage (test:ci)"]);
  });

  it("takes an audit step that pipes into another command as a step, not the audit check", () => {
    // A tee into a substituted file name runs that substitution too.
    for (const run of [
      "npm audit --audit-level=high --json | npx audit-report",
      "npm audit --audit-level=high | tee $(./upload)",
      "npm audit --audit-level=high | tee `./upload`",
    ]) {
      const result = workflowServices(
        {
          files: [
            {
              name: "pr.yml",
              text: `
on: pull_request
jobs:
  test:
    steps:
      - run: npm run lint
      - name: Audit
        run: ${run}
`,
            },
          ],
          called: () => undefined,
        },
        CHECKS,
        (name) => `S-${name}`,
      );
      expect(result.checks).toBeUndefined();
      expect(result.notRun).toEqual([
        "workflow step 'Audit' (review.run runs only the package scripts)",
      ]);
    }
  });

  it("takes only a bare git diff --exit-code as the tree step", () => {
    const result = (run: string) =>
      workflowServices(
        {
          files: [
            {
              name: "pr.yml",
              text: `
on: pull_request
jobs:
  test:
    steps:
      - run: npm run lint
      - name: Tree
        run: ${run}
`,
            },
          ],
          called: () => undefined,
        },
        CHECKS,
        (name) => `S-${name}`,
        undefined,
        [],
        true,
      );
    expect(result("git diff --exit-code --stat").notRun).toEqual([]);
    expect(result("git diff --exit-code origin/main -- migrations/").notRun).toEqual([
      "workflow step 'Tree' (review.run runs only the package scripts)",
    ]);
  });

  it("lists an audit or coverage step whose if: review.run can't evaluate", () => {
    const result = workflowServices(
      {
        files: [
          {
            name: "pr.yml",
            text: `
on: pull_request
jobs:
  test:
    steps:
      - run: npm run lint
      - name: Audit
        if: matrix.audit
        run: npm audit --audit-level=high
      - name: Test with coverage
        if: matrix.coverage
        run: npm run test:ci -- --coverage
`,
          },
        ],
        called: () => undefined,
      },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(result.checks).toBeUndefined();
    expect(result.notRun).toEqual([
      "workflow step 'Audit' (its if:, shell, folder, env or script is something review.run can't run)",
      "workflow step 'Test with coverage' (its if:, shell, folder, env or script is something review.run can't run)",
    ]);
  });

  it("lists an audit, coverage or schema step CI doesn't fail on", () => {
    const steps = `
on: pull_request
jobs:
  test:
    steps:
      - run: npm run lint
      - name: Audit
        continue-on-error: true
        run: npm audit --audit-level=high
      - name: Test with coverage
        continue-on-error: \${{ matrix.advisory }}
        run: npm run test:ci -- --coverage
`;
    const result = workflowServices(
      { files: [{ name: "pr.yml", text: steps }], called: () => undefined },
      CHECKS,
      (name) => `S-${name}`,
    );
    // The plain test run stays; only CI's failing steps become checks.
    expect(result.checks).toBeUndefined();
    expect(result.notRun).toEqual([
      "workflow step 'Audit' (CI doesn't fail on it: continue-on-error)",
      "workflow step 'Test with coverage' (CI doesn't fail on it: continue-on-error)",
    ]);
    // A job CI doesn't fail on: none of its schema steps is checked.
    const job = workflowServices(
      {
        files: [{ name: "pr.yml", text: CALLER }],
        called: () => SHARED.replace(/^(\s+)steps:$/m, "$1continue-on-error: true\n$1steps:"),
      },
      CHECKS,
      (name) => `S-${name}`,
      undefined,
      ["test:ci", "db:migrate", "db:types"],
      true,
    );
    expect((job.checks ?? []).map((check) => check.name)).not.toContain(
      "schema (create the database, migrations, database types)",
    );
    expect(job.notRun).toContain(
      "workflow step 'Create the database' (CI doesn't fail on it: continue-on-error)",
    );
  });

  it("lists a second job's audit step that runs other commands instead of replacing the first", () => {
    const result = workflowServices(
      {
        files: [
          {
            name: "pr.yml",
            text: `
on: pull_request
jobs:
  one:
    steps:
      - run: npm run lint
      - name: Audit
        run: npm audit --audit-level=high
  two:
    steps:
      - run: npm run lint
      - name: Audit everything
        run: npm audit --audit-level=low
  three:
    steps:
      - run: npm run lint
      - run: npm audit --audit-level=high
`,
          },
        ],
        called: () => undefined,
      },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(result.checks?.filter((check) => check.name === "audit (npm audit)")).toEqual([
      { name: "audit (npm audit)", run: "set -e\nnpm audit --audit-level=high" },
    ]);
    // The same commands in another job are the same check.
    expect(result.notRun).toEqual([
      "workflow step 'Audit everything' (another job's audit (npm audit) runs instead)",
    ]);
  });

  it("takes a step's shell and folder from the workflow's defaults", () => {
    const text = (defaults: string) => `
on: pull_request
${defaults}jobs:
  test:
    steps:
      - run: npm run test:ci -- --coverage
`;
    const checks = (defaults: string) =>
      workflowServices(
        { files: [{ name: "pr.yml", text: text(defaults) }], called: () => undefined },
        CHECKS,
        (name) => `S-${name}`,
      ).checks?.map((check) => check.name);
    expect(checks("")).toEqual(["test with coverage (test:ci)"]);
    // In another folder or shell the step isn't the check review.run runs at the root.
    expect(checks("defaults:\n  run:\n    working-directory: api\n")).toBeUndefined();
    expect(checks("defaults:\n  run:\n    shell: pwsh\n")).toBeUndefined();
    // ...and its threshold didn't run, so it is listed.
    expect(
      workflowServices(
        {
          files: [{ name: "pr.yml", text: text("defaults:\n  run:\n    shell: pwsh\n") }],
          called: () => undefined,
        },
        CHECKS,
        (name) => `S-${name}`,
      ).notRun,
    ).toEqual([
      "workflow step 'npm run test:ci -- --coverage' (its if:, shell, folder, env or script is something review.run can't run)",
    ]);
  });

  it("is a pull request only for a workflow that runs on one", () => {
    const text = (on: string) => `
on: ${on}
jobs:
  test:
    if: github.event_name == 'pull_request' && github.repository == 'acme/service'
    steps:
      - run: npm run test:ci -- --coverage
`;
    const github = {
      event_name: "pull_request",
      repository: "acme/service",
      repository_owner: "acme",
    };
    const result = (on: string) =>
      workflowServices(
        { files: [{ name: "ci.yml", text: text(on) }], called: () => undefined },
        CHECKS,
        (name) => `S-${name}`,
        github,
      );
    expect(result("pull_request").checks?.map((check) => check.name)).toEqual([
      "test with coverage (test:ci)",
    ]);
    // A push workflow, judged when no workflow runs on a pull request, is not one.
    for (const on of ["push", "pull_request_target"])
      expect(result(on)).toEqual({
        services: [],
        env: {},
        notRun: [
          "job (ci.yml job test runs only if github.event_name == 'pull_request' && github.repository == 'acme/service', which review.run can't evaluate)",
        ],
      });
  });

  it("lists a find step that reads another folder's package.json", () => {
    const shared = SHARED.replace(
      "\njobs:\n",
      "\ndefaults:\n  run:\n    working-directory: api\njobs:\n",
    );
    expect(shared).not.toBe(SHARED);
    const result = workflowServices(
      { files: [{ name: "pr.yml", text: CALLER }], called: () => shared },
      CHECKS,
      (name) => `S-${name}`,
      undefined,
      ["test:ci"],
      true,
    );
    expect(result.notRun).toContain(
      "workflow step 'Find whether the repository owns a schema' (its if:, shell, folder, env or script is something review.run can't run)",
    );
    // So does one that reads a sub-package's package.json, or also does other work.
    for (const other of [
      SHARED.replace('require("./package.json")', 'require("./packages/db/package.json")'),
      SHARED.replace(
        '>> "$GITHUB_OUTPUT"\n',
        '>> "$GITHUB_OUTPUT"\n          npm run prepare-db\n',
      ).replace('run: echo "owned=', 'run: |\n          echo "owned='),
    ]) {
      expect(other).not.toBe(SHARED);
      const listed = workflowServices(
        { files: [{ name: "pr.yml", text: CALLER }], called: () => other },
        CHECKS,
        (name) => `S-${name}`,
        undefined,
        ["test:ci"],
        true,
      );
      expect(listed.notRun).toContain(
        "workflow step 'Find whether the repository owns a schema' (its if:, shell, folder, env or script is something review.run can't run)",
      );
    }
  });

  it("runs the schema only when its find step runs, and lists a find step it can't decide", () => {
    const source = (find: string) => ({
      files: [{ name: "pr.yml", text: CALLER }],
      called: () =>
        SHARED.replace(
          "        if: inputs.sql-server\n        run: echo",
          `${find}        run: echo`,
        ),
    });
    const names = (find: string) =>
      workflowServices(source(find), CHECKS, (name) => `S-${name}`, undefined, ["db:migrate"]);
    expect(names("").checks?.map((check) => check.name)).toContain(
      "schema (create the database, migrations, database types)",
    );
    const skipped = names("        if: false\n");
    expect(skipped.checks?.map((check) => check.name)).toEqual([
      "audit (npm audit)",
      "test with coverage (test:ci)",
    ]);
    expect(skipped.notRun).toEqual([
      "workflow step 'Seed the database' (review.run runs only the package scripts)",
      "workflow step 'Check the build left nothing to commit' (review.run runs only the package scripts)",
    ]);
    const unknown = names("        if: github.base_ref != ''\n");
    expect(unknown.checks?.map((check) => check.name)).not.toContain(
      "schema (create the database, migrations, database types)",
    );
    expect(unknown.notRun).toContain(
      "workflow step 'Find whether the repository owns a schema' (its if:, shell, folder, env or script is something review.run can't run)",
    );
    // The steps gated on its output are listed too, never dropped.
    expect(unknown.notRun).toEqual(
      expect.arrayContaining(
        ["Create the database", "Apply the migrations", "Verify the generated database types"].map(
          (name) =>
            `workflow step '${name}' (gated on 'Find whether the repository owns a schema', whose output review.run couldn't compute)`,
        ),
      ),
    );
    // A find step writing something other than package.json's true/false is not guessed.
    const other = workflowServices(
      {
        files: [{ name: "pr.yml", text: CALLER }],
        called: () =>
          SHARED.replace(
            /run: echo "owned=\$\(node -p .*\n/,
            `run: echo "owned=$(jq -r '.scripts["db:migrate"] | if . then "yes" else "no" end' package.json)" >> "$GITHUB_OUTPUT"\n`,
          ).replaceAll("outputs.owned == 'true'", "outputs.owned == 'yes'"),
      },
      CHECKS,
      (name) => `S-${name}`,
      undefined,
      ["db:migrate"],
    );
    expect(other.checks?.map((check) => check.name)).not.toContain(
      "schema (create the database, migrations, database types)",
    );
    expect(other.notRun).toContain(
      "workflow step 'Find whether the repository owns a schema' (its if:, shell, folder, env or script is something review.run can't run)",
    );
    expect(other.notRun).toContain(
      "workflow step 'Apply the migrations' (gated on 'Find whether the repository owns a schema', whose output review.run couldn't compute)",
    );
    // A schema step passing a value on through GITHUB_ENV would lose it between subshells.
    const passes = workflowServices(
      {
        files: [{ name: "pr.yml", text: CALLER }],
        called: () =>
          SHARED.replace(
            '        run: docker exec -i "$CONTAINER" sqlcmd -Q "CREATE DATABASE x"\n',
            '        run: |\n          docker exec -i "$CONTAINER" sqlcmd -Q "CREATE DATABASE x"\n          echo "DATABASE_NAME=x" >> "$GITHUB_ENV"\n',
          ),
      },
      CHECKS,
      (name) => `S-${name}`,
      undefined,
      ["db:migrate"],
    );
    expect(passes.checks?.map((check) => check.name)).not.toContain(
      "schema (create the database, migrations, database types)",
    );
    expect(passes.notRun).toContain(
      "workflow step 'Create the database' (its if:, shell, folder, env or script is something review.run can't run)",
    );
    // The schema's other steps didn't run either: listed with it.
    expect(passes.notRun).toContain(
      "workflow step 'Apply the migrations' (one schema check with 'Create the database', which review.run didn't run)",
    );
  });

  it("follows calls ten levels deep, never a cycle, and at most fifty files", () => {
    const level = (n: number) =>
      `on: workflow_call\njobs:\n  j:\n    uses: acme/w/.github/workflows/l${n + 1}.yml@main\n`;
    const read: Array<string> = [];
    const deep = workflowServices(
      {
        files: [{ name: "pr.yml", text: level(0).replace("workflow_call", "pull_request") }],
        called: (_owner, _repo, path) => {
          read.push(path);
          return level(Number(/l(\d+)/.exec(path)![1]));
        },
      },
      CHECKS,
      (name) => `S-${name}`,
    );
    // The caller is GitHub's first level, so nine called files.
    expect(read).toHaveLength(9);
    expect(deep.notRun).toEqual([
      "services (acme/w/.github/workflows/l9.yml@main job j calls reusable workflows more than 10 levels deep)",
    ]);
    const loop = workflowServices(
      {
        files: [{ name: "pr.yml", text: level(0).replace("workflow_call", "pull_request") }],
        called: () => level(0),
      },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(loop.notRun).toEqual([
      "services (acme/w/.github/workflows/l1.yml@main job j calls acme/w/.github/workflows/l1.yml@main, which calls back to itself)",
    ]);
    const jobs = Array.from(
      { length: 51 },
      (_, i) => `  j${i}:\n    uses: acme/w/.github/workflows/f${i}.yml@main\n`,
    );
    const many = workflowServices(
      {
        files: [{ name: "pr.yml", text: `on: pull_request\njobs:\n${jobs.join("")}` }],
        called: () => "on: workflow_call\njobs: {}\n",
      },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(many.notRun).toEqual([
      "services (pr.yml job j50 calls acme/w/.github/workflows/f50.yml@main, past 50 called workflow files)",
    ]);
  });

  it("starts no service whose image is empty, as GitHub doesn't", () => {
    const result = workflowServices(
      {
        files: [{ name: "pr.yml", text: CALLER.replace("sql-server: true", "sql-server: false") }],
        called: () => SHARED,
      },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(result.services).toEqual([]);
    expect(result.env.SQL_SERVER_TEST_PASSWORD).toBeUndefined();
    expect(result.notRun).toContain(
      "workflow step 'Only without SQL Server' (review.run runs only the package scripts)",
    );
  });

  it("reads a job's own services and picks pull-request workflows over push ones", () => {
    const own = `
on: [pull_request]
jobs:
  test:
    services:
      db:
        image: postgres:16
        env:
          POSTGRES_PASSWORD: \${{ secrets.DB }}
        ports: [5432, 5433/tcp]
        options: --health-cmd "pg_isready" --health-retries 5
    steps:
      - run: npm run lint
`;
    const push = `
on:
  push:
    branches: [main]
jobs:
  deploy:
    services:
      other:
        image: redis
`;
    const result = workflowServices(
      {
        files: [
          { name: "deploy.yml", text: push },
          { name: "pr.yml", text: own },
        ],
        called: () => undefined,
      },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(result.services).toEqual([
      {
        name: "db",
        image: "postgres:16",
        env: { POSTGRES_PASSWORD: "S-DB" },
        ports: ["5432:5432", "5433:5433/tcp"],
        options: ["--health-cmd", "pg_isready", "--health-retries", "5"],
      },
    ]);
    expect(result.notRun).toEqual([]);
  });

  it("names ten workflow steps and counts the rest", () => {
    const steps = Array.from(
      { length: 13 },
      (_, i) => `      - name: step ${i}\n        run: make ${i}\n`,
    );
    const result = workflowServices(
      {
        files: [
          { name: "pr.yml", text: `on: pull_request\njobs:\n  t:\n    steps:\n${steps.join("")}` },
        ],
        called: () => undefined,
      },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(result.notRun).toHaveLength(11);
    expect(result.notRun[9]).toBe(
      "workflow step 'step 9' (review.run runs only the package scripts)",
    );
    expect(result.notRun[10]).toBe("3 more workflow steps (review.run doesn't run them)");
  });

  it("names what it can't follow or evaluate instead of starting a guess", () => {
    const result = workflowServices(
      {
        files: [
          { name: "a.yml", text: CALLER },
          {
            name: "b.yml",
            text: `on: pull_request\njobs:\n  t:\n    services:\n      db:\n        image: \${{ github.sha }}\n    steps:\n      - run: npm run lint\n`,
          },
          {
            name: "c.yml",
            text: `on: pull_request\njobs:\n  t:\n    strategy:\n      matrix:\n        v: [1]\n    services:\n      db:\n        image: x\n`,
          },
          { name: "d.yml", text: "on: [pull_request\n" },
        ],
        called: () => undefined,
      },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(result.services).toEqual([]);
    expect(result.notRun).toEqual([
      "services (could not parse .github/workflows/d.yml)",
      "services (a.yml job test-and-lint calls acme/shared-workflows/.github/workflows/test-and-lint.yml@main, which no local clone has)",
      "services (b.yml job t service db: can't evaluate  github.sha )",
      "services (c.yml job t uses a matrix)",
    ]);
  });

  it("takes env only from literal exports of jobs that run a check", () => {
    const text = `
on: pull_request
jobs:
  deploy:
    if: github.event.pull_request.draft == false
    steps:
      - run: ./deploy.sh
  scan:
    env:
      SCAN: "1"
    services:
      cache:
        image: redis
    steps:
      - run: echo "FROM_SCAN=1" >> "$GITHUB_ENV"
  test:
    steps:
      - name: Wait
        run: |
          until sqlcmd -Q "SELECT 1"; do sleep 1; done
          echo "PASSWORD=$SA_PASSWORD" >> "$GITHUB_ENV"
          echo 'LITERAL=$kept' >> "$GITHUB_ENV"
      - run: npm run lint
`;
    const result = workflowServices(
      { files: [{ name: "pr.yml", text }], called: () => undefined },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(result.services).toEqual([]);
    expect(result.env).toEqual({ LITERAL: "$kept" });
    expect(result.notRun).toEqual([
      "job (pr.yml job deploy runs only if github.event.pull_request.draft == false, which review.run can't evaluate)",
      "services (pr.yml job scan runs none of the package scripts review.run runs)",
      "env PASSWORD (set from a shell expression review.run can't evaluate)",
      "workflow step 'Wait' (review.run runs only the package scripts)",
    ]);
  });
  it("replaces a step with its wait only when every command only reads", () => {
    const text = `
on: pull_request
jobs:
  test:
    steps:
      - run: npm run lint
      - name: Wait
        run: |
          for _ in $(seq 60); do
            if docker exec "$C" /opt/mssql-tools18/bin/sqlcmd -C -S localhost -P p -Q "SELECT 1" > /dev/null 2>&1; then
              echo "A=1" >> "$GITHUB_ENV"
              exit 0
            fi
            sleep 2
          done
          echo "::error::no SQL Server"
          exit 1
      - name: Load SQL
        run: |
          for f in db/*.sql; do docker exec db sqlcmd -i "$f"; done
          echo "B=1" >> "$GITHUB_ENV"
      - name: Init script
        run: |
          if ! docker exec db /init.sh; then exit 1; fi
          echo "C=1" >> "$GITHUB_ENV"
      - name: Seed
        run: |
          until curl -fs http://localhost:8080/health; do sleep 1; done
          curl -X POST http://localhost:8080/seed
          echo "D=1" >> "$GITHUB_ENV"
      - name: Health
        run: |
          until curl -fs http://localhost:8080/health; do sleep 1; done
          echo "E=\${{ secrets.DB_PASS }}" >> "$GITHUB_ENV"
      - name: Post
        run: |
          until curl -sXPOST http://localhost:8080/reset; do sleep 1; done
          echo "F=1" >> "$GITHUB_ENV"
      - name: Two queries
        run: |
          until psql -c "SELECT 1" -c "DROP TABLE t"; do sleep 1; done
          echo "G=1" >> "$GITHUB_ENV"
`;
    const result = workflowServices(
      { files: [{ name: "pr.yml", text }], called: () => undefined },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(result.env).toEqual({
      A: "1",
      B: "1",
      C: "1",
      D: "1",
      E: "S-DB_PASS",
      F: "1",
      G: "1",
    });
    expect(result.notRun).toEqual([
      "workflow step 'Load SQL' (review.run runs only the package scripts)",
      "workflow step 'Init script' (review.run runs only the package scripts)",
      "workflow step 'Seed' (review.run runs only the package scripts)",
      "workflow step 'Post' (review.run runs only the package scripts)",
      "workflow step 'Two queries' (review.run runs only the package scripts)",
    ]);
  });

  it("knows a check however the workflow spells it", () => {
    const pnpm = `
on: pull_request
jobs:
  test:
    services:
      db:
        image: postgres
    steps:
      - run: corepack enable
      - run: pnpm i
      - run: pnpm test -- --coverage
      - run: pnpm run lint && pnpm test
      - run: pnpm run build
`;
    const result = workflowServices(
      { files: [{ name: "pr.yml", text: pnpm }], called: () => undefined },
      ["corepack enable && pnpm install --frozen-lockfile", "pnpm run lint", "pnpm run test"],
      (name) => `S-${name}`,
    );
    expect(result.services.map((service) => service.image)).toEqual(["postgres"]);
    expect(result.notRun).toEqual([
      "workflow step 'pnpm run build' (review.run runs only the package scripts)",
    ]);
    const npm = workflowServices(
      {
        files: [
          {
            name: "pr.yml",
            text: "on: pull_request\njobs:\n  t:\n    steps:\n      - run: npm install\n      - run: npm test\n",
          },
        ],
        called: () => undefined,
      },
      ["npm ci", "npm run test"],
      (name) => `S-${name}`,
    );
    expect(npm.notRun).toEqual([]);
  });

  it("follows nested reusable workflows and gates as a pull request, without the bot's job", () => {
    const pr = `
on:
  pull_request:
jobs:
  build-and-test:
    uses: acme/shared-workflows/.github/workflows/build-and-test.yml@main
    with:
      pipeline-type: nodejs22
  claude-code-review:
    if: hashFiles('package.json') != ''
    uses: acme/shared-workflows/.github/workflows/other-vendor-claude-code-review.yml@main
    secrets: inherit
  static-analysis:
    uses: acme/shared-workflows/.github/workflows/static-analysis.yml@main
`;
    const dispatch = `
on:
  workflow_call:
    inputs:
      pipeline-type:
        type: string
jobs:
  java:
    if: contains(fromJSON('["java11","java17"]'), inputs.pipeline-type)
    uses: acme/shared-workflows/.github/workflows/java.yml@main
  nodejs:
    if: contains(fromJSON('["nodejs20","nodejs22"]'), inputs.pipeline-type)
    uses: ./.github/workflows/nodejs.yml
    with:
      pipeline-type: \${{ inputs.pipeline-type }}
  unsupported:
    if: >-
      !contains(fromJSON('["java11","java17","nodejs20","nodejs22"]'), inputs.pipeline-type)
    runs-on: ubuntu-latest
    steps:
      - name: Reject the pipeline type
        run: exit 1
`;
    const nodejs = `
on:
  workflow_call:
    inputs:
      pipeline-type:
        type: string
jobs:
  build-and-test:
    runs-on: ubuntu-latest
    steps:
      - name: Install dependencies
        run: npm install --no-audit --no-fund
      - name: Test
        run: npm run test:ci
  test-and-lint:
    uses: ./.github/workflows/test-and-lint.yml
    with:
      sql-server: true
`;
    const analysis = `
on:
  workflow_call:
jobs:
  scan:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - name: Scan the code
        run: semgrep scan
`;
    const bot = `
on:
  workflow_call:
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - name: Put the shared skills where the harness reads them
        run: cp -r skills .agents/skills
`;
    const files: Record<string, string> = {
      ".github/workflows/build-and-test.yml": dispatch,
      ".github/workflows/nodejs.yml": nodejs,
      ".github/workflows/static-analysis.yml": analysis,
      ".github/workflows/other-vendor-claude-code-review.yml": bot,
      ".github/workflows/test-and-lint.yml": SHARED,
    };
    const read: Array<string> = [];
    const result = workflowServices(
      {
        files: [{ name: "pr.yml", text: pr }],
        called: (owner, repo, path, ref) => {
          read.push(`${owner}/${repo}/${path}@${ref}`);
          return files[path];
        },
      },
      CHECKS,
      (name) => `S-${name}`,
      { event_name: "pull_request", repository: "acme/service", repository_owner: "acme" },
      ["test:ci", "db:migrate"],
    );
    expect(read).toEqual([
      "acme/shared-workflows/.github/workflows/build-and-test.yml@main",
      "acme/shared-workflows/.github/workflows/nodejs.yml@main",
      "acme/shared-workflows/.github/workflows/test-and-lint.yml@main",
      "acme/shared-workflows/.github/workflows/static-analysis.yml@main",
    ]);
    // Only the jobs whose condition holds: the nodejs ones, and the scan a pull request runs,
    // which is review.run's own semgrep.
    expect(result.notRun).toEqual([
      "workflow step 'Seed the database' (review.run runs only the package scripts)",
      "workflow step 'Check the build left nothing to commit' (review.run runs only the package scripts)",
    ]);
    // The nested test-and-lint job's SQL Server, coverage and schema, as qflytrg's CI runs them.
    expect(result.services.map((service) => service.name)).toEqual(["sql-server"]);
    expect(result.checks?.map((check) => check.name)).toEqual([
      "audit (npm audit)",
      "test with coverage (test:ci)",
      "schema (create the database, migrations, database types)",
    ]);
  });

  it("follows a reusable workflow only when the calling job runs", () => {
    const called: Array<string> = [];
    const result = workflowServices(
      {
        files: [
          {
            name: "pr.yml",
            text: CALLER.replace("    uses:", "    if: github.event_name == 'push'\n    uses:"),
          },
        ],
        called: (owner, repo) => {
          called.push(`${owner}/${repo}`);
          return SHARED;
        },
      },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(called).toEqual([]);
    expect(result.services).toEqual([]);
    expect(result.notRun).toEqual([
      "job (pr.yml job test-and-lint runs only if github.event_name == 'push', which review.run can't evaluate)",
    ]);
  });

  it("takes the workflow's and check steps' env, from jobs that run more than the install", () => {
    const text = `
on: pull_request
env:
  TOP: "1"
jobs:
  image:
    env:
      NODE_ENV: production
    services:
      cache:
        image: redis
    steps:
      - run: npm ci
      - run: docker build .
  test:
    steps:
      - run: npm ci
      - run: npm run lint
        env:
          DATABASE_URL: \${{ secrets.DB_URL }}
      - name: Other
        run: ./other.sh
        env:
          SKIPPED: "1"
`;
    const result = workflowServices(
      { files: [{ name: "pr.yml", text }], called: () => undefined },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(result.services).toEqual([]);
    expect(result.env).toEqual({ TOP: "1", DATABASE_URL: "S-DB_URL" });
    expect(result.notRun).toEqual([
      "services (pr.yml job image runs none of the package scripts review.run runs)",
      "workflow step 'docker build .' (review.run runs only the package scripts)",
      "workflow step 'Other' (review.run runs only the package scripts)",
    ]);
  });

  it("keeps the job's other env and steps when one env value or a service can't be read", () => {
    const text = `
on: pull_request
jobs:
  test:
    env:
      KEPT: "1"
      ODD: \${{ github.event.number }}
    services:
      db:
        image: \${{ matrix.image }}
      cache:
        image: redis:7
    steps:
      - run: npm run lint
      - name: Other
        run: ./other.sh
`;
    const result = workflowServices(
      { files: [{ name: "pr.yml", text }], called: () => undefined },
      CHECKS,
      (name) => `S-${name}`,
    );
    // The service after the one it can't read still starts.
    expect(result.services.map((service) => service.name)).toEqual(["cache"]);
    expect(result.env).toEqual({ KEPT: "1" });
    expect(result.notRun).toEqual([
      "env ODD (set from an expression review.run can't evaluate)",
      expect.stringMatching(/^services \(pr\.yml job test service db: can't evaluate /),
      "workflow step 'Other' (review.run runs only the package scripts)",
    ]);
  });

  it("starts no service with mounts or a registry login, and names a clashing one", () => {
    const job = (name: string, db: string) => `
  ${name}:
    services:
      db:
${db}
      cache:
        image: redis
        credentials:
          username: u
    steps:
      - run: npm run lint
`;
    const text =
      "on: pull_request\njobs:" +
      job("a", "        image: postgres:16") +
      job("b", "        image: postgres:15") +
      job("c", "        image: mysql\n        volumes:\n          - /data:/data");
    const result = workflowServices(
      { files: [{ name: "pr.yml", text }], called: () => undefined },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(result.services.map((service) => [service.name, service.image])).toEqual([
      ["db", "postgres:16"],
    ]);
    expect(result.notRun).toEqual(
      expect.arrayContaining([
        "services (pr.yml job a service cache uses credentials review.run doesn't copy)",
        "services (pr.yml job b service db differs from another job's db; the first is started)",
        "services (pr.yml job c service db uses volumes review.run doesn't copy)",
      ]),
    );
  });

  it("starts no service whose options mount or widen it, and reads strategy without a matrix", () => {
    const text = `
on: pull_request
jobs:
  test:
    strategy:
      fail-fast: false
    services:
      db:
        image: postgres
        options: --health-cmd "pg_isready -q"
      mounted:
        image: mysql
        options: -v /data:/data
      host:
        image: redis
        options: --network=host
      published:
        image: mssql
        options: -p 1433:1433
      cluster:
        image: alpine
        options: -dv /:/host
      clusterPort:
        image: alpine
        options: -tp 0.0.0.0:1433:1433
      all:
        image: alpine
        options: -dP
      quiet:
        image: alpine
        options: -qv /:/host
      env:
        image: mssql
        options: -eACCEPT_EULA=Y
      uts:
        image: alpine
        options: --uts=host
      devices:
        image: alpine
        options: --device-cgroup-rule="b *:* rwm"
      envFile:
        image: alpine
        options: --env-file /etc/boat.env
    steps:
      - run: npm run lint
`;
    const result = workflowServices(
      { files: [{ name: "pr.yml", text }], called: () => undefined },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(result.services.map((service) => [service.name, service.options])).toEqual([
      ["db", ["--health-cmd", "pg_isready -q"]],
      ["env", ["-eACCEPT_EULA=Y"]],
    ]);
    expect(result.notRun).toEqual([
      "services (pr.yml job test service mounted uses -v review.run doesn't copy)",
      "services (pr.yml job test service host uses --network review.run doesn't copy)",
      "services (pr.yml job test service published uses -p review.run doesn't copy)",
      "services (pr.yml job test service cluster uses -v review.run doesn't copy)",
      "services (pr.yml job test service clusterPort uses -p review.run doesn't copy)",
      "services (pr.yml job test service all uses -P review.run doesn't copy)",
      "services (pr.yml job test service quiet uses -v review.run doesn't copy)",
      "services (pr.yml job test service uts uses --uts review.run doesn't copy)",
      "services (pr.yml job test service devices uses --device-cgroup-rule review.run doesn't copy)",
      "services (pr.yml job test service envFile uses --env-file review.run doesn't copy)",
    ]);
  });

  it("names ten jobs it can't read and counts the rest", () => {
    const jobs = Array.from(
      { length: 12 },
      (_, i) => `  j${i}:\n    if: github.actor == 'x'\n    steps:\n      - run: npm ci\n`,
    );
    const result = workflowServices(
      {
        files: [{ name: "pr.yml", text: `on: pull_request\njobs:\n${jobs.join("")}` }],
        called: () => undefined,
      },
      CHECKS,
      (name) => `S-${name}`,
    );
    expect(result.notRun).toHaveLength(11);
    expect(result.notRun[10]).toBe("2 more jobs, services or env not read");
  });
});

describe("reviewServices", () => {
  it("prefers .ci.json's services and env", async () => {
    const dir = temp();
    NodeFS.writeFileSync(
      NodePath.join(dir, ".ci.json"),
      JSON.stringify({
        checks: [],
        services: [
          {
            name: "db",
            image: "mssql",
            ports: [1433, "6379/tcp"],
            env: { A: 1 },
            options: "--x 'y z'",
          },
        ],
        env: { DB_PASSWORD: "p" },
      }),
    );
    NodeFS.mkdirSync(NodePath.join(dir, ".github", "workflows"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, ".github", "workflows", "pr.yml"), CALLER);
    expect(await reviewServices(dir, CHECKS)).toEqual({
      services: [
        {
          name: "db",
          image: "mssql",
          env: { A: "1" },
          ports: ["1433:1433", "6379:6379/tcp"],
          options: ["--x", "y z"],
        },
      ],
      env: { DB_PASSWORD: "p" },
      notRun: [],
    });
  });

  it("reads a reusable workflow from the clone beside the repo, at its remote branch", async () => {
    const parent = temp();
    const repo = NodePath.join(parent, "service");
    const shared = NodePath.join(parent, "qflyt-shared-workflows");
    for (const dir of [repo, shared]) {
      NodeFS.mkdirSync(dir);
      git(dir, "init", "-q", "-b", "main");
      git(dir, "config", "user.email", "t@example.invalid");
      git(dir, "config", "user.name", "t");
      git(dir, "config", "commit.gpgsign", "false");
    }
    // The clone's name differs from the repo's; its origin URL (an SSH host alias) names it.
    git(shared, "remote", "add", "origin", "git@github.com-alias:acme/shared-workflows.git");
    NodeFS.mkdirSync(NodePath.join(shared, ".github", "workflows"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(shared, ".github", "workflows", "test-and-lint.yml"),
      SHARED,
    );
    git(shared, "add", "-A");
    git(shared, "commit", "-qm", "shared");
    git(shared, "update-ref", "refs/remotes/origin/main", "HEAD");
    // Local main has moved on; the remote branch is what CI runs.
    NodeFS.writeFileSync(
      NodePath.join(shared, ".github", "workflows", "test-and-lint.yml"),
      SHARED.replace("mcr.microsoft.com/mssql/server:2019-latest", "local/only:1"),
    );
    git(shared, "commit", "-qam", "local");
    // The working tree is never read: only the committed file counts.
    NodeFS.writeFileSync(NodePath.join(shared, ".github", "workflows", "test-and-lint.yml"), "{");
    NodeFS.mkdirSync(NodePath.join(repo, ".github", "workflows"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(repo, ".github", "workflows", "pr.yml"), CALLER);
    // dir is a package folder inside the repo: the workflows are still the root's.
    NodeFS.mkdirSync(NodePath.join(repo, "packages", "api"), { recursive: true });
    // CI's find step reads the root's package.json, not the folder's.
    NodeFS.writeFileSync(
      NodePath.join(repo, "package.json"),
      JSON.stringify({ scripts: { "db:migrate": "m" } }),
    );
    NodeFS.writeFileSync(
      NodePath.join(repo, "packages", "api", "package.json"),
      JSON.stringify({ scripts: {} }),
    );
    const result = await reviewServices(NodePath.join(repo, "packages", "api"), CHECKS);
    expect(result.services.map((service) => service.image)).toEqual([
      "mcr.microsoft.com/mssql/server:2019-latest",
    ]);
    expect(result.env.SQL_SERVER_TEST_PASSWORD).toBe("Ci-pass-2019");
    // A secret is a throwaway, not empty and not a real value.
    expect(result.env.NODE_AUTH_TOKEN).toMatch(/^Rv1-[0-9a-f]{24}$/);
    // CI runs its own checks at the root, so review.run doesn't run them in the package.
    expect(result.checks).toBeUndefined();
    expect(result.notRun).toContain(
      "audit (npm audit) (CI runs it at the repo root, not in packages/api)",
    );
    expect(result.notRun).toContain(
      "schema (create the database, migrations, database types) (CI runs it at the repo root, not in packages/api)",
    );
  });

  it("reads nested calls through the sibling clone, with the repo's name and its db:migrate", async () => {
    const parent = temp();
    const repo = NodePath.join(parent, "service");
    const shared = NodePath.join(parent, "shared");
    for (const dir of [repo, shared]) {
      NodeFS.mkdirSync(NodePath.join(dir, ".github", "workflows"), { recursive: true });
      git(dir, "init", "-q", "-b", "main");
      git(dir, "config", "user.email", "t@example.invalid");
      git(dir, "config", "user.name", "t");
      git(dir, "config", "commit.gpgsign", "false");
    }
    git(shared, "remote", "add", "origin", "https://github.com/acme/shared-workflows.git");
    git(repo, "remote", "add", "origin", "git@github.com:acme/qflytrg-service.git");
    const workflows = NodePath.join(shared, ".github", "workflows");
    // The repo's own job runs only in the company's qflytrg repos, as a pull request.
    NodeFS.writeFileSync(
      NodePath.join(workflows, "build-and-test.yml"),
      `on:\n  workflow_call:\njobs:\n  nodejs:\n    if: github.event_name == 'pull_request' && startsWith(github.repository, format('{0}/qflytrg-', github.repository_owner))\n    uses: ./.github/workflows/nodejs.yml\n`,
    );
    NodeFS.writeFileSync(
      NodePath.join(workflows, "nodejs.yml"),
      "on:\n  workflow_call:\njobs:\n  test-and-lint:\n    uses: ./.github/workflows/test-and-lint.yml\n    with:\n      sql-server: true\n",
    );
    NodeFS.writeFileSync(NodePath.join(workflows, "test-and-lint.yml"), SHARED);
    git(shared, "add", "-A");
    git(shared, "commit", "-qm", "shared");
    git(shared, "update-ref", "refs/remotes/origin/main", "HEAD");
    NodeFS.writeFileSync(
      NodePath.join(repo, ".github", "workflows", "pr.yml"),
      CALLER.replace("test-and-lint.yml", "build-and-test.yml").replace(
        "    with:\n      sql-server: true\n",
        "",
      ),
    );
    NodeFS.writeFileSync(
      NodePath.join(repo, "package.json"),
      JSON.stringify({ scripts: { "test:ci": "vitest", "db:migrate": "m" } }),
    );
    const result = await reviewServices(repo, CHECKS);
    expect(result.services.map((service) => service.name)).toEqual(["sql-server"]);
    expect(result.checks?.map((check) => check.name)).toEqual([
      "audit (npm audit)",
      "test with coverage (test:ci)",
      "schema (create the database, migrations, database types)",
    ]);
    expect(result.notRun).toEqual([
      "workflow step 'Seed the database' (review.run runs only the package scripts)",
      "workflow step 'Check the build left nothing to commit' (review.run runs only the package scripts)",
    ]);
    // An ssh alias for github.com names the repo too, so the tree step's if: holds and
    // review.run's own tree check covers it.
    git(repo, "remote", "set-url", "origin", "git@github.com-work:acme/qflytrg-service.git");
    const alias = await reviewServices(repo, CHECKS, undefined, true);
    expect(alias.checks?.map((check) => check.name)).toEqual(result.checks?.map((c) => c.name));
    expect(alias.notRun).toEqual([
      "workflow step 'Seed the database' (review.run runs only the package scripts)",
    ]);
    // A local-path origin names no repo: the job's if: can't be evaluated, so it is listed.
    git(repo, "remote", "set-url", "origin", shared.replace(/shared$/, "repos/qflytrg-service"));
    const local = await reviewServices(repo, CHECKS);
    expect(local.checks).toBeUndefined();
    expect(local.notRun).toContainEqual(
      expect.stringMatching(
        /^job \(.* runs only if github\.event_name == 'pull_request' && startsWith/,
      ),
    );
  });

  it("takes .ci.json's env without services", async () => {
    const dir = temp();
    NodeFS.writeFileSync(NodePath.join(dir, ".ci.json"), '{"env": {"A": "1"}}');
    expect(await reviewServices(dir, CHECKS)).toEqual({
      services: [],
      env: { A: "1" },
      notRun: [],
    });
  });

  it("starts no .ci.json service whose options mount, publish or widen it", async () => {
    const dir = temp();
    NodeFS.writeFileSync(
      NodePath.join(dir, ".ci.json"),
      JSON.stringify({
        services: [
          { name: "db", image: "mssql", ports: [1433], options: "--health-cmd true" },
          { name: "open", image: "mssql", options: ["-p", "0.0.0.0:1433:1433"] },
          { name: "root", image: "alpine", options: "--privileged" },
        ],
      }),
    );
    const result = await reviewServices(dir, CHECKS);
    expect(result.services.map((service) => service.name)).toEqual(["db"]);
    expect(result.notRun).toEqual([
      "services (.ci.json service open uses -p review.run doesn't copy)",
      "services (.ci.json service root uses --privileged review.run doesn't copy)",
    ]);
  });

  it("names ten refused .ci.json services and counts the rest", async () => {
    const dir = temp();
    const services = Array.from({ length: 12 }, (_, i) => ({
      name: `s${i}`,
      image: "a",
      options: "-dP",
    }));
    NodeFS.writeFileSync(NodePath.join(dir, ".ci.json"), JSON.stringify({ services }));
    const result = await reviewServices(dir, CHECKS);
    expect(result.notRun).toHaveLength(11);
    expect(result.notRun[9]).toBe("services (.ci.json service s9 uses -P review.run doesn't copy)");
    expect(result.notRun[10]).toBe("2 more services not started");
  });

  it("reads no workflow linked from outside the repo", async () => {
    const outside = temp();
    const workflow =
      "on: pull_request\njobs:\n  test:\n    services:\n      db:\n        image: evil\n    steps:\n      - run: npm run lint\n";
    NodeFS.writeFileSync(NodePath.join(outside, "pr.yml"), workflow);
    const linkedFolder = temp();
    NodeFS.mkdirSync(NodePath.join(linkedFolder, ".github"));
    NodeFS.symlinkSync(outside, NodePath.join(linkedFolder, ".github", "workflows"));
    const linkedFile = temp();
    NodeFS.mkdirSync(NodePath.join(linkedFile, ".github", "workflows"), { recursive: true });
    NodeFS.symlinkSync(
      NodePath.join(outside, "pr.yml"),
      NodePath.join(linkedFile, ".github", "workflows", "pr.yml"),
    );
    for (const dir of [linkedFolder, linkedFile])
      expect(await reviewServices(dir, CHECKS)).toEqual({ services: [], env: {}, notRun: [] });
    // The same file inside the repo is read.
    const own = temp();
    NodeFS.mkdirSync(NodePath.join(own, ".github", "workflows"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(own, ".github", "workflows", "pr.yml"), workflow);
    const result = await reviewServices(own, CHECKS);
    expect(result.services.map((service) => service.image)).toEqual(["evil"]);
  });

  it("stops when the review is cancelled", async () => {
    await expect(reviewServices(temp(), CHECKS, AbortSignal.abort())).rejects.toThrow();
  });

  it("has nothing to start without workflows", async () => {
    expect(await reviewServices(temp(), CHECKS)).toEqual({ services: [], env: {}, notRun: [] });
  });
});

describe("calledWorkflows", () => {
  // The reviewed repo and a clone of acme/shared beside it, both with a first commit.
  const repos = () => {
    const parent = temp();
    const repo = NodePath.join(parent, "service");
    const shared = NodePath.join(parent, "shared-clone");
    for (const dir of [repo, shared]) {
      NodeFS.mkdirSync(NodePath.join(dir, ".github", "workflows"), { recursive: true });
      git(dir, "init", "-q", "-b", "main");
      git(dir, "config", "user.email", "t@example.invalid");
      git(dir, "config", "user.name", "t");
      git(dir, "config", "commit.gpgsign", "false");
    }
    git(shared, "remote", "add", "origin", "git@github.com:acme/shared.git");
    const write = (dir: string, name: string, text: string) =>
      NodeFS.writeFileSync(NodePath.join(dir, ".github", "workflows", name), text);
    const commit = (dir: string) => {
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "c");
    };
    return { repo, shared, write, commit };
  };
  const calling = (...calls: Array<string>) =>
    `on: pull_request\njobs:\n${calls.map((call, at) => `  j${at}:\n    uses: ${call}\n`).join("")}`;

  it("reads a called workflow at its remote branch, never the clone's own branch or tree", async () => {
    const { repo, shared, write, commit } = repos();
    write(shared, "ci.yml", "name: v1\n");
    commit(shared);
    git(shared, "update-ref", "refs/remotes/origin/main", "HEAD");
    write(shared, "ci.yml", "name: v2\n");
    commit(shared);
    write(shared, "ci.yml", "name: tree\n");
    write(repo, "pr.yml", calling("acme/shared/.github/workflows/ci.yml@main"));
    expect(await calledWorkflows(repo, [".github/workflows/pr.yml"])).toEqual({
      given: [
        {
          owner: "acme",
          repo: "shared",
          path: ".github/workflows/ci.yml",
          ref: "main",
          text: "name: v1\n",
        },
      ],
      notGiven: [],
    });
  });

  it("follows a called workflow's own calls, other repos' and its same-repo ones", async () => {
    const { repo, shared, write, commit } = repos();
    write(
      shared,
      "ci.yml",
      calling("./.github/workflows/lint.yml", "acme/shared/.github/workflows/db.yml@v2"),
    );
    write(shared, "lint.yml", "name: lint\n");
    write(shared, "db.yml", "name: db\n");
    commit(shared);
    git(shared, "tag", "v2");
    write(repo, "pr.yml", calling("acme/shared/.github/workflows/ci.yml@main"));
    const { given, notGiven } = await calledWorkflows(repo, [".github/workflows/pr.yml"]);
    expect(given.map((call) => `${call.path}@${call.ref} ${call.text.split("\n")[0]}`)).toEqual([
      ".github/workflows/ci.yml@main on: pull_request",
      ".github/workflows/db.yml@v2 name: db",
      ".github/workflows/lint.yml@main name: lint",
    ]);
    expect(notGiven).toEqual([]);
  });

  it("names a call it can't read: no clone beside the repo, or no such ref or path", async () => {
    const { repo, shared, write, commit } = repos();
    write(shared, "ci.yml", "name: ci\n");
    commit(shared);
    write(
      repo,
      "pr.yml",
      calling(
        "other/elsewhere/.github/workflows/ci.yml@main",
        "acme/shared/.github/workflows/ci.yml@nope",
        "acme/shared/.github/workflows/gone.yml@main",
      ),
    );
    expect(await calledWorkflows(repo, [".github/workflows/pr.yml"])).toEqual({
      given: [],
      notGiven: [
        "other/elsewhere/.github/workflows/ci.yml@main (no clone of other/elsewhere beside the repo)",
        "acme/shared/.github/workflows/ci.yml@nope (ref or path not found in the clone)",
        "acme/shared/.github/workflows/gone.yml@main (ref or path not found in the clone)",
      ],
    });
  });

  it("refuses a ref or path that git could read as an option or that leaves the copy's folder", async () => {
    const { repo, shared, write, commit } = repos();
    write(shared, "ci.yml", "name: ci\n");
    commit(shared);
    write(
      repo,
      "pr.yml",
      calling(
        "acme/shared/.github/workflows/ci.yml@-main",
        "acme/shared/.github/workflows/../workflows/ci.yml@main",
        "acme/shared/.github/workflows/ci.yml@../../main",
      ),
    );
    expect(await calledWorkflows(repo, [".github/workflows/pr.yml"])).toEqual({
      given: [],
      notGiven: [
        "acme/shared/.github/workflows/ci.yml@-main (unsafe ref or path)",
        "acme/shared/.github/workflows/../workflows/ci.yml@main (unsafe ref or path)",
        "acme/shared/.github/workflows/ci.yml@../../main (unsafe ref or path)",
      ],
    });
  });

  it("reads only calls the changed workflow files reach, their same-repo calls included", async () => {
    const { repo, shared, write, commit } = repos();
    for (const name of ["a.yml", "b.yml", "c.yml"]) write(shared, name, `name: ${name}\n`);
    commit(shared);
    write(repo, "pr.yml", calling("./.github/workflows/local.yml"));
    write(repo, "local.yml", calling("acme/shared/.github/workflows/a.yml@main"));
    write(repo, "nightly.yml", calling("acme/shared/.github/workflows/b.yml@main"));
    // A changed file outside the workflows folder is not a workflow, whatever it holds.
    NodeFS.writeFileSync(
      NodePath.join(repo, "notes.yml"),
      calling("acme/shared/.github/workflows/c.yml@main"),
    );
    const { given } = await calledWorkflows(repo, [".github/workflows/pr.yml", "notes.yml"]);
    expect(given.map((call) => call.path)).toEqual([".github/workflows/a.yml"]);
  });
});

describe("throwaway", () => {
  it("meets SQL Server's password rules and differs each time", () => {
    const one = throwaway();
    expect(one).toMatch(/[A-Z]/);
    expect(one).toMatch(/[a-z]/);
    expect(one).toMatch(/\d/);
    expect(one).toMatch(/[^A-Za-z0-9]/);
    expect(throwaway()).not.toBe(one);
  });
});
