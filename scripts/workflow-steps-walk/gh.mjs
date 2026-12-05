// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// A stand-in for the signed-in GitHub CLI the app's pull request buttons use, for the workflow steps
// walk only. It does what those buttons ask, on the stand-in GitHub, as its own made-up person.
import * as NodeFS from "node:fs";

const args = process.argv.slice(2);
const text = args.join(" ");
const option = (name) => args[args.indexOf(name) + 1];
const {
  GH_WALK_TOKEN: token,
  GH_WALK_LOGIN: login,
  GH_WALK_SLUG: slug,
  GH_WALK_LOG: log,
} = process.env;
NodeFS.appendFileSync(log, `${text.replace(/\s+/g, " ").slice(0, 400)}\n`);
const print = (value) => console.log(typeof value === "string" ? value : JSON.stringify(value));
const api = async (method, route, body) => {
  const reply = await fetch(`https://api.github.com/${route.replace(/^\//, "")}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "user-agent": "gh-stand-in",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await reply.json().catch(() => null);
  if (!reply.ok) {
    console.error(`gh: ${data?.message ?? "failed"} (HTTP ${reply.status})`);
    process.exit(1);
  }
  return data;
};
const unknown = () => {
  console.error("the stand-in gh does not do this");
  process.exit(1);
};

if (text.startsWith("--version")) print("gh version 2.83.0 (stand-in)");
else if (text.startsWith("auth status"))
  print({
    hosts: { "github.com": [{ state: "success", active: true, host: "github.com", login }] },
  });
else if (text.startsWith("api user")) print(login);
else if (text.startsWith("repo view") && text.includes("defaultBranchRef")) print("main");
else if (text.startsWith("repo view") && text.includes("mergeCommitAllowed"))
  print({
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
    rebaseMergeAllowed: true,
    viewerPermission: "WRITE",
  });
else if (text.startsWith("pr list") && args.includes("--head")) {
  const branch = option("--head").split(":").at(-1);
  const pulls = await api(
    "GET",
    `repos/${slug}/pulls?per_page=100&head=${encodeURIComponent(`${slug.split("/")[0]}:${branch}`)}`,
  );
  print(
    pulls
      .filter(({ state }) => state === "open")
      .map((pull) => ({
        number: pull.number,
        title: pull.title,
        url: pull.html_url,
        baseRefName: pull.base.ref,
        headRefName: pull.head.ref,
        state: "OPEN",
        isDraft: false,
        mergedAt: null,
        closedAt: null,
        isCrossRepository: false,
        headRepository: { name: slug.split("/")[1], nameWithOwner: slug },
        headRepositoryOwner: { login: slug.split("/")[0] },
      })),
  );
} else if (text.startsWith("pr create")) {
  const made = await api("POST", `repos/${slug}/pulls`, {
    title: option("--title"),
    body: NodeFS.readFileSync(option("--body-file"), "utf8"),
    base: option("--base"),
    head: option("--head"),
  });
  print(made.html_url);
} else if (text.startsWith("pr merge"))
  await api("PUT", `repos/${slug}/pulls/${args[2]}/merge`, {});
else if (
  text.startsWith("api graphql") &&
  text.includes("viewerPermission") &&
  !text.includes("reviewThreads")
)
  print({
    data: {
      repository: {
        viewerPermission: "WRITE",
        pullRequest: { viewerCanUpdate: true, viewerDidAuthor: false },
      },
    },
  });
else if (
  /^api --hostname github\.com repos\/[^/]+\/[^/]+\/pulls\/\d+ --jq \{number, repositoryId/.test(
    text,
  )
) {
  const pull = await api("GET", args[3]);
  print({
    number: pull.number,
    repositoryId: pull.base.repo.id,
    ref: pull.head.ref,
    headRepositoryId: pull.head.repo?.id ?? null,
  });
} else if (text.startsWith("api --method")) {
  const route = args.find((value) => value.startsWith("repos/"));
  print(
    await api(
      option("--method"),
      route,
      args.includes("--input") ? JSON.parse(NodeFS.readFileSync(0, "utf8")) : undefined,
    ),
  );
} else unknown();
