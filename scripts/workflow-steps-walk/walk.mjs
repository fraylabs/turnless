// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// The workflow steps walk: the real server and web pages in a
// throwaway company. Run by scripts/check-workflow-steps-boat.sh on Boat only.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Company, delay, openBrowser, until } from "./company.mjs";
import { GitHub } from "./github.mjs";

const [dir, out, tls, chrome] = process.argv.slice(2);
if (!chrome) throw Error("Run by scripts/check-workflow-steps-boat.sh, on Boat only");
const BUILDER = { login: "bo-builder", token: "made-up-builder-token", push: true };
const REVIEWER = { login: "rae-reviewer", token: "made-up-reviewer-token", push: true };
const OTHER = { login: "otto-other", token: "made-up-other-token", push: true };
const LEAD = "seat-lead",
  OWNER = "seat-owner",
  GH = "seat-github",
  CODER = "seat-coder";
const REPO = { slug: "made-up-shop/refund-shop", id: "900001" };
// A revision with digits, as real ones have: the app hides long strings that mix them.
const head = (letter) => NodeCrypto.createHash("sha1").update(letter).digest("hex");
const COUPON_TITLES = [
  "Coupon display on the checkout page for customers reviewing their order: field placement",
  "Coupon display on the checkout page for customers reviewing their order: label wording",
];

// --- What was checked ---------------------------------------------------------------------

// Parts to run, for the broken-hold proof; all of them otherwise.
const only = process.env.WALK_PARTS?.split(" ");
const results = [];
const line = (entry) =>
  `${entry.state} ${entry.id} ${entry.what}${entry.got === undefined ? "" : `\n     got: ${entry.got}`}${entry.want === undefined ? "" : `\n     want: ${entry.want}`}`;
const record = (entry) => {
  results.push(entry);
  console.log(line(entry));
  NodeFS.appendFileSync(NodePath.join(out, "results.txt"), `${line(entry)}\n`);
};
const show = (value) => (typeof value === "string" ? value : JSON.stringify(value));
/** Exactly this answer, or the check is red. */
const same = (id, what, got, want) =>
  record({
    id,
    what,
    state: JSON.stringify(got) === JSON.stringify(want) ? "PASS" : "FAIL",
    got: show(got),
    ...(JSON.stringify(got) === JSON.stringify(want) ? {} : { want: show(want) }),
  });
const holds = (id, what, value, got) =>
  record({
    id,
    what,
    state: value ? "PASS" : "FAIL",
    ...(got === undefined ? {} : { got: show(got).slice(0, 1500) }),
  });
const note = (id, what, got) =>
  record({ id, what, state: "NOTE", ...(got === undefined ? {} : { got: show(got) }) });
/** One part of the walk; a fault inside it is red and the rest still runs. */
async function part(id, what, run, ready = () => true) {
  console.log(`--- ${id} ${what}`);
  if (only && !only.includes(id)) return;
  if (!ready())
    return record({
      id: `${id}.skipped`,
      what,
      state: "FAIL",
      got: "not run: an earlier part stopped",
    });
  try {
    await run();
  } catch (error) {
    record({
      id: `${id}.stopped`,
      what,
      state: "FAIL",
      got: error.stack?.split("\n").slice(0, 4).join(" ") ?? String(error),
    });
    await shot(`stopped-${id}`).catch(() => {});
  }
}

// --- The company, GitHub and the pages ----------------------------------------------------

const github = new GitHub({
  people: [BUILDER, REVIEWER, OTHER],
  slug: REPO.slug,
  id: REPO.id,
  reviewBot: "walk-checkbot",
});
const company = new Company({
  dir,
  port: 13915,
  seats: [
    { id: LEAD, title: "Company Lead" },
    { id: OWNER, title: "Item Owner" },
    { id: GH, title: "GitHub Seat" },
    { id: CODER, title: "Coder" },
  ],
  administrators: [LEAD],
  remote: `https://github.com/${REPO.slug}.git`,
  caFile: NodePath.join(tls, "ca.crt"),
  vault: { [GH]: { "/walk/github/token": BUILDER.token } },
  panel: { ...OTHER, slug: REPO.slug },
  log: console.log,
});
let browser,
  desktop,
  phone,
  keys = 0;
const key = () => `walk-${++keys}`;
const DESKTOP = { width: 1400, height: 950 };
const PHONE = { width: 390, height: 844 };
let pictures = 0;
async function shot(name, page = desktop) {
  const file = `${String(++pictures).padStart(2, "0")}-${name}.png`;
  // Past the pages' 120 ms fade, so labels are drawn.
  await page.waitForTimeout(400);
  await page.screenshot({ path: NodePath.join(out, file), fullPage: true });
  return file;
}

/** Ask as a seat; returns {ok, result, text}. */
const ask = (seat, request) => company.seat(seat).call(request);
/** A command that must work. */
async function must(seat, request) {
  const reply = await ask(seat, request);
  if (!reply.ok) throw Error(`${seat} ${request.command}: ${reply.text}`);
  return reply.result;
}
// Every refusal of the turnless tool reaches a seat behind these words, workflow or not.
const TOOL = "The project Board operation failed: ";
/** The words a refused command was answered with ("(accepted)" when it was not refused). */
const words = (reply) => {
  if (reply.ok) return `(accepted) ${show(reply.result).slice(0, 200)}`;
  return reply.text.startsWith(TOOL) ? reply.text.slice(TOOL.length) : reply.text;
};
async function refused(id, what, seat, request, want) {
  same(id, what, words(await ask(seat, request)), want);
}

/** A change made from a shell: curl with a person's own token, straight to GitHub. */
function curl(person, method, route, body) {
  return new Promise((resolve, reject) =>
    NodeChildProcess.execFile(
      "curl",
      [
        "-sS",
        "--cacert",
        NodePath.join(tls, "ca.crt"),
        "-X",
        method,
        "-H",
        `Authorization: Bearer ${person.token}`,
        "-H",
        "Content-Type: application/json",
        ...(body ? ["-d", JSON.stringify(body)] : []),
        "-w",
        "\n%{http_code}",
        `https://api.github.com${route}`,
      ],
      (error, stdout) => {
        if (error) return reject(error);
        const at = stdout.lastIndexOf("\n");
        resolve({
          status: Number(stdout.slice(at + 1)),
          body: JSON.parse(stdout.slice(0, at) || "null"),
        });
      },
    ),
  );
}

const item = async (number, seat = LEAD) =>
  await must(seat, { command: "issue.read", issue: number });
const step = async (number) => {
  const { step: current, workflowWarnings } = await item(number);
  return {
    index: current.index,
    phase: current.phase,
    waitsOn: current.waitsOn,
    back: current.backCount,
    warnings: workflowWarnings,
  };
};
const events = (number, kind) =>
  company.read(
    "SELECT kind,body,actor,created_at FROM turnless_item_events WHERE issue=? AND kind=? ORDER BY sequence",
    number,
    kind,
  );
const read = (number) => must(GH, { command: "pr.read", key: key(), issue: number });

// --- The company owner, in the pages ------------------------------------------------------

const cardsSeen = new Set();
const inboxCards = (page) => page.locator('section[aria-label="Inbox"] article');
const cardTitle = (card) => card.locator("p").first();
const marker = /<!--\s*turnless-(?:publication|pr):/;
const titleMatch = new Map([
  ["Ok this issue?", "Ok this issue?"],
  ["Send this to the tech lead", "to the tech lead"],
  ["Did the tech lead say yes?", /Did the tech lead say yes\?|Tech lead said yes\?/i],
  ["Ok this PR?", "Ok this PR?"],
  ["Merge Refund button?", /Merge Refund button\?|Refund button.*Merge\?/i],
]);
async function clipboard(card) {
  await card.getByRole("button", { name: "Copy", exact: true }).click();
  return desktop.evaluate(() => navigator.clipboard.readText());
}
async function approvalTitle(card, id, title) {
  same(
    `400.title.${id}`,
    "the approval card title names the item",
    (await cardTitle(card).innerText()).includes(title),
    true,
  );
}
/**
 * The company owner's answer on the open card with this title, pressed in the real Inbox page. A
 * card that does not offer the answer as a button is red (once for each kind of card); the answer is
 * then typed into its Reply box, so the rest of the walk can still run.
 */
async function tap(title, answer, has = "", inspect) {
  await desktop.goto(`${company.base}/inbox`);
  const titled = inboxCards(desktop).filter({ hasText: titleMatch.get(title) ?? title });
  await titled.first().waitFor({ timeout: 60_000 });
  await delay(1_000);
  const cards =
    has && (await titled.filter({ hasText: has }).count())
      ? titled.filter({ hasText: has })
      : titled;
  const count = await cards.count();
  if (count !== 1)
    throw Error(`${count} open cards read "${title}"; a person could not tell them apart`);
  const card = cards.first();
  const text = (await card.innerText()).replace(/\s+/g, " ");
  const kind = /^Accept workflow|^Approve |^Merge /.exec(title)?.[0].trim() ?? title;
  const slug = kind
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/-$/, "")
    .toLowerCase();
  const picture = await shot(`card-${slug}`);
  const inspected = await inspect?.(card, text);
  const control = card.getByRole("button", { name: answer, exact: true });
  const offered = (await control.count()) > 0;
  const buttons = await card.getByRole("button").allInnerTexts();
  if (!cardsSeen.has(`${kind}:${answer}`)) {
    cardsSeen.add(`${kind}:${answer}`);
    holds(
      `card.${slug}.${answer.replace(/ /g, "-").toLowerCase()}`,
      `the Inbox card "${title}" offers ${answer} as a button (${picture})`,
      offered,
      { buttons, text },
    );
  }
  if (offered) {
    await until(`${answer} to be enabled`, () => control.isEnabled(), { timeout: 30_000 });
    await control.click();
  } else {
    await card.getByRole("textbox").fill(answer);
    const send = card.getByRole("button", { name: /^(Reply|Send)$/ });
    await until("the reply to be enabled", () => send.isEnabled(), { timeout: 30_000 });
    await send.click();
  }
  return { text, picture, inspected };
}
const shown = async (number, page = desktop) => {
  await page.goto(`${company.base}/issues/${number}`);
  const section = page.getByRole("region", { name: "Workflow" });
  await section.waitFor({ timeout: 45_000 });
  return (await section.innerText()).replace(/\n+/g, "\n");
};
const listed = async (number, page = desktop) => {
  await page.goto(`${company.base}/issues`);
  const row = page.locator(`a[href$="/issues/${number}"]`);
  await row.first().waitFor({ timeout: 45_000 });
  return (await row.first().innerText()).replace(/\n+/g, "\n");
};
/** Measure sideways scroll and identify overflowing elements without logging their text. */
const sideways = (page) =>
  page.evaluate(() => {
    const root = document.documentElement;
    const scrollers = [...document.querySelectorAll("*")].filter(
      (node) => /auto|scroll/.test(getComputedStyle(node).overflowX) && node.clientWidth > 300,
    );
    const pixels = Math.max(
      ...[root, ...scrollers].map((node) => node.scrollWidth - node.clientWidth),
    );
    const overflow =
      pixels > 0
        ? [...document.querySelectorAll("article *")]
            .filter(
              (node) =>
                node.scrollWidth > node.clientWidth &&
                getComputedStyle(node).overflowX === "visible",
            )
            .map((node) => [node.tagName, node.className, node.scrollWidth - node.clientWidth])
        : [];
    return { pixels, overflow };
  });
/** The item and the Issues list at one step, desktop and phone width, with the step asserted on each. */
async function stepPictures(number, at, steps = SEVEN, tag = "step") {
  const label = `${at}/${steps.length} ${steps[at - 1].name}`;
  for (const [size, page] of [
    ["desktop", desktop],
    ["phone", phone],
  ]) {
    const text = await shown(number, page);
    holds(
      `1c.${tag}${at}.item.${size}`,
      `item page (${size}) says ${label} (${await shot(`${tag}-${at}-item-${size}`, page)})`,
      text.includes(label),
    );
    if (size === "phone") {
      const { pixels, overflow } = await sideways(page);
      same(
        `1c.${tag}${at}.item.sideways`,
        `item page (phone width) does not scroll sideways at step ${at} (px)`,
        pixels,
        0,
      );
      if (pixels)
        note(`1c.${tag}${at}.overflow`, "elements drawing outside their own width", overflow);
    }
    const row = await listed(number, page);
    holds(
      `1c.${tag}${at}.list.${size}`,
      `Issues list (${size}) says ${label} (${await shot(`${tag}-${at}-list-${size}`, page)})`,
      row.includes(label),
    );
  }
}
/** Close what a seat still has open, as a seat does at the end of its work, so new work is next. */
async function clear(seat) {
  for (const { id } of company.read(
    "SELECT id FROM turnless_tasks WHERE owner=? AND state!='done' AND id NOT IN (SELECT task_id FROM turnless_workflow_questions)",
    seat,
  )) {
    const reply = await ask(seat, {
      command: "task.dispose",
      id,
      outcome: "done",
      result: "Done for the walk.",
    });
    if (!reply.ok) console.log(`could not close ${id}: ${words(reply)}`);
  }
}
/** Red means the page draws it red, not only that the words are there. */
async function red(page, text) {
  const found = page.getByText(text, { exact: true }).first();
  await found.waitFor({ timeout: 30_000 });
  return found.evaluate((node) => {
    const canvas = document.createElement("canvas").getContext("2d");
    canvas.fillStyle = getComputedStyle(node).color;
    canvas.fillRect(0, 0, 1, 1);
    const [r, g, b] = canvas.getImageData(0, 0, 1, 1).data;
    return { red: r > 120 && r > g * 1.8 && r > b * 1.8, rgb: [r, g, b] };
  });
}

// --- The two workflows --------------------------------------------------------------------

const SEVEN = [
  ["Create issue", "ownerYes", "you", "you ok the exact draft and the app posts it"],
  ["Ask for approval", "ownerYes", "you", "you send it to the tech lead and tap Sent"],
  ["Yes / no", "outsideYes", "the tech lead's yes", "the tech lead says yes"],
  ["Create PR", "ownerYes", "you", "you ok the title and description and the app opens it"],
  [
    "Ask for review",
    "conditions",
    "the checks",
    "checks are green, no review-bot comment is open and review is requested",
  ],
  ["Review", "outsideYes", "the reviewer", "the reviewer approves this revision"],
  ["Merge", "ownerYes", "you", "you tap Merge and the GitHub seat merges it"],
].map(([name, kind, waitsOn, movesWhen]) => ({ name, kind, waitsOn, movesWhen }));
const THREE = [
  ["Build", "work", "the item owner", "the work is handed in"],
  ["Say yes", "ownerYes", "you", "you tap Ok"],
  ["Ship", "work", "the item owner", "the result is handed in"],
].map(([name, kind, waitsOn, movesWhen]) => ({ name, kind, waitsOn, movesWhen }));
const GITHUB = {
  seat: GH,
  login: BUILDER.login,
  vaultPath: "/walk/github/token",
  techLead: "tess-lead",
  reviewer: REVIEWER.login,
  reviewBot: "walk-checkbot",
};

const W = {
  step2: (title) => `${title} waits at step 2 on the company owner.`,
  step3: (title) => `${title} waits at step 3 on the tech lead's yes.`,
  open: "Step 4: the PR opens after the company owner oks it.",
  request: "Step 5: request review after the checks pass and review-bot comments are resolved.",
  merge: "Step 7: merge after the company owner approves this revision.",
  seat: "Only the workflow’s named GitHub seat can perform this action",
  checks: "Step 5 waits for successful checks on this revision.",
  threads: "Step 5 waits for open review-bot comments to be resolved.",
};

/** A draft, its Ok in the page, and its post to GitHub. Returns the tracker number. */
async function publish(
  title,
  headRef,
  workflow = "Issue to merge",
  body = `${title}: made-up work.`,
) {
  const draft = await must(OWNER, {
    command: "issue.draft",
    key: key(),
    workflow: { name: workflow, version: 1 },
    owner: OWNER,
    title,
    body,
    wanted: `${title} works`,
    doneMeans: "It is merged",
    repository: REPO,
    headRef,
  });
  await tap("Ok this issue?", "Ok", title);
  return until("the draft to be approved and posted", async () => {
    const reply = await ask(GH, { command: "issue.publishDraft", key: key(), draft: draft.id });
    return reply.ok ? reply.result : null;
  });
}
async function toStep(title, headRef, target, revision) {
  const { issue } = await publish(title, headRef);
  if (target <= 2) return issue;
  await tap("Send this to the tech lead", "Sent", title);
  await until("step 3", async () => (await step(issue)).index === 3);
  if (target === 3) return issue;
  await must(OWNER, {
    command: "step.source",
    key: key(),
    issue,
    url: "https://example.test/lead-says-yes",
  });
  await tap("Did the tech lead say yes?", "Confirm", "");
  await until("step 4", async () => (await step(issue)).index === 4);
  if (target === 4) return issue;
  github.push(headRef, revision);
  github.checks.set(revision, "SUCCESS");
  await must(OWNER, {
    command: "step.handIn",
    key: key(),
    issue,
    proof: { title: `${title} change`, body: "Made-up change.", head: revision },
  });
  await tap("Ok this PR?", "Ok", headRef);
  await until(
    "the PR to open",
    async () => (await ask(GH, { command: "pr.open", key: key(), issue })).ok,
  );
  if (target === 5) return issue;
  await until(
    "review to be requested",
    async () => (await ask(GH, { command: "pr.requestReviewer", key: key(), issue })).ok,
  );
  if (target === 6) return issue;
  await delay(1_200);
  github.review(
    github.pulls.findLast(({ head: at }) => at.ref === headRef).number,
    REVIEWER.login,
    "APPROVED",
  );
  await read(issue);
  return issue;
}

/** What the PR buttons ask the server (pullRequests.runAction / requestReviewers), over the page's socket. */
const button = {
  merge: (number) =>
    company.rpc("pullRequests.runAction", {
      projectId: company.project.id,
      repository: REPO.slug,
      number,
      action: "merge",
    }),
  request: (number) =>
    company.rpc("pullRequests.requestReviewers", {
      projectId: company.project.id,
      repository: REPO.slug,
      number,
      reviewers: [{ id: REVIEWER.login, kind: "user" }],
      requested: true,
    }),
};
button.create = () =>
  company.rpc("git.runStackedAction", {
    actionId: key(),
    cwd: company.workspace,
    action: "create_pr",
  });
const said = (exit) => {
  if (exit.exit?._tag === "Success") return "(done)";
  const text = JSON.stringify(exit);
  const found =
    text.match(/"(?:detail|message)":"((?:[^"\\]|\\.)*[Ss]tep \d(?:[^"\\]|\\.)*)"/) ??
    text.match(/"detail":"((?:[^"\\]|\\.)*)"/);
  return found ? JSON.parse(`"${found[1]}"`) : text.slice(0, 400);
};

// --- The walk -----------------------------------------------------------------------------

process.on("unhandledRejection", (error) =>
  record({
    id: "0.unhandled",
    what: "unhandled",
    state: "FAIL",
    got: String(error?.stack ?? error),
  }),
);
NodeFS.writeFileSync(
  NodePath.join(out, "results.txt"),
  `Boat walk, not the live app. Source: ${process.env.WALK_SOURCE ?? "not given"}\n`,
);
// A walk that hangs says so and ends, instead of holding the machine.
setTimeout(
  () => {
    record({ id: "0.deadline", what: "the walk reached its time limit", state: "FAIL" });
    void finish();
  },
  Number(process.env.WALK_LIMIT_MINUTES ?? 30) * 60_000,
).unref();
await github.listen({
  key: NodeFS.readFileSync(NodePath.join(tls, "api.key")),
  cert: NodeFS.readFileSync(NodePath.join(tls, "api.crt")),
  port: 443,
  host: "127.0.0.1",
});
let one, three, early2, early4, outside, wrong, pr;
let accepted = false;
try {
  await company.prepare();
  await company.start();
  await company.found();
  for (const { id } of company.seats) await company.wake(id);
  await until("every seat's own session", () => company.seats.every(({ id }) => company.seat(id)), {
    timeout: 120_000,
  });
  browser = await openBrowser(chrome);
  const context = await browser.newContext({ viewport: DESKTOP, colorScheme: "light" });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: company.base });
  await context.addInitScript(() => {
    const name = "t3code:client-settings:v1";
    const old = JSON.parse(localStorage.getItem(name) ?? "{}");
    localStorage.setItem(
      name,
      JSON.stringify({
        ...old,
        onboardingCompletedAt: old.onboardingCompletedAt ?? "2026-01-01T00:00:00.000Z",
      }),
    );
  });
  desktop = await context.newPage();
  await desktop.goto(company.pairingUrl());
  await until("the page to be signed in", async () => !desktop.url().includes("/pair"), {
    timeout: 60_000,
  });
  phone = await context.newPage();
  await phone.setViewportSize(PHONE);

  await part(
    "0",
    "a workflow holds only once the company owner accepts it in the page",
    async () => {
      const before = await ask(OWNER, { command: "workflow.read", name: "Issue to merge" });
      same(
        "0.1",
        "before Accept the workflow does not exist",
        words(before),
        "Workflow version not found",
      );
      await must(OWNER, {
        command: "workflow.propose",
        key: key(),
        name: "Issue to merge",
        change: { github: GITHUB, steps: SEVEN },
        reason: "Show each step and hold it for its person.",
      });
      await must(OWNER, {
        command: "workflow.propose",
        key: key(),
        name: "Three steps",
        change: { github: GITHUB, steps: THREE },
        reason: "A short one.",
      });
      const [card] = company.read(
        "SELECT t.id,t.version,json_extract(t.question,'$.id') AS question FROM turnless_tasks t JOIN messages m ON m.id=t.id WHERE m.title='Accept workflow Issue to merge?'",
      );
      await refused(
        "0.2",
        "an administrator cannot accept it",
        LEAD,
        {
          command: "task.answer",
          key: key(),
          id: card.id,
          expectedVersion: card.version,
          questionId: card.question,
          answer: "Accept",
        },
        "Only the company owner accepts a workflow.",
      );
      await desktop.goto(`${company.base}/inbox`);
      const box = desktop
        .locator("article")
        .filter({ hasText: "Accept workflow Issue to merge?" })
        .getByRole("textbox");
      await desktop
        .getByText("Accept workflow Issue to merge?")
        .first()
        .waitFor({ timeout: 60_000 });
      if (await box.count()) {
        await box.fill("yes");
        await desktop
          .locator("article")
          .filter({ hasText: "Accept workflow Issue to merge?" })
          .getByRole("button", { name: "Reply" })
          .click();
        await delay(6_000);
        note(
          "card.typed-yes",
          `what the page says when a person types an ordinary yes (${await shot("card-typed-yes")})`,
          await desktop
            .locator("article")
            .filter({ hasText: "Accept workflow Issue to merge?" })
            .innerText(),
        );
      }
      await tap("Accept workflow Issue to merge?", "Accept");
      await until(
        "the workflow",
        async () => (await ask(OWNER, { command: "workflow.read", name: "Issue to merge" })).ok,
      );
      await tap("Accept workflow Three steps?", "Accept");
      await until(
        "the short workflow",
        async () => (await ask(OWNER, { command: "workflow.read", name: "Three steps" })).ok,
      );
      const read = await must(OWNER, { command: "workflow.read", name: "Issue to merge" });
      same(
        "0.3",
        "accepted as version 1 with seven steps",
        [read.version, read.steps.map(({ name }) => name)],
        [1, SEVEN.map(({ name }) => name)],
      );
      accepted = true;
      await must(LEAD, {
        command: "skills.create",
        key: key(),
        name: "walk-work",
        text: "---\nname: walk-work\ndescription: Does one made-up piece of work for the walk.\n---\n\n# Do it\n\nDo the brief.\n",
      });
    },
  );

  await part(
    "1a",
    "step 1: nothing reaches GitHub before the Ok on the exact draft",
    async () => {
      await refused(
        "1a.1",
        "issue.open may not skip the draft",
        OWNER,
        {
          command: "issue.open",
          key: key(),
          title: "Refund button",
          body: "x",
          workflow: { name: "Issue to merge", version: 1 },
        },
        "A workflow issue must enter through a private draft",
      );
      const draft = await must(OWNER, {
        command: "issue.draft",
        key: key(),
        workflow: { name: "Issue to merge", version: 1 },
        owner: OWNER,
        title: "Refund button",
        body: "First words.",
        wanted: "A refund button",
        doneMeans: "It refunds",
        repository: REPO,
        headRef: "refund-button",
      });
      const [card] = company.read(
        "SELECT t.id,t.version,json_extract(t.question,'$.id') AS question FROM turnless_tasks t WHERE t.id LIKE ? AND t.state='waiting'",
        `${draft.id}:approval:%`,
      );
      await refused(
        "1a.2",
        "issue.publishDraft before Ok",
        GH,
        { command: "issue.publishDraft", key: key(), draft: draft.id },
        "Step 1: approve this version before posting.",
      );
      await refused(
        "1a.3",
        "issue.publishDraft by a seat that is not the GitHub seat",
        OWNER,
        { command: "issue.publishDraft", key: key(), draft: draft.id },
        "Only the workflow’s named GitHub seat can post the issue",
      );
      await refused(
        "1a.4",
        "an administrator cannot answer the card",
        LEAD,
        {
          command: "task.answer",
          key: key(),
          id: card.id,
          expectedVersion: card.version,
          questionId: card.question,
          answer: "Ok",
        },
        "Only the company owner passes step 1.",
      );
      const diagramUrl = "https://preview-image.invalid/refund.png";
      const diagramAlt = "Refund button diagram";
      const editedBody = [
        "Second words.",
        "<table><tr><th>Control</th></tr><tr><td>Refund button</td></tr></table>",
        `![${diagramAlt}](${diagramUrl})`,
      ].join("\n\n");
      const edited = await must(OWNER, {
        command: "issue.editDraft",
        key: key(),
        draft: draft.id,
        version: draft.version,
        body: editedBody,
      });
      same("1a.5", "editing makes version 2", edited.version, 2);
      note(
        "1c.step1",
        "step 1 has no item page: before the post the item does not exist. The list then, and the card, are the pictures of step 1",
        [
          await (async () => {
            await desktop.goto(`${company.base}/issues`);
            await delay(4_000);
            return shot("step-1-list-desktop");
          })(),
          await (async () => {
            await phone.goto(`${company.base}/issues`);
            await delay(4_000);
            return shot("step-1-list-phone", phone);
          })(),
        ],
      );
      same(
        "1a.5b",
        "no item is on the tracker before the Ok",
        (await must(LEAD, { command: "issue.list" })).items?.length ??
          (await must(LEAD, { command: "issue.list" })).issues.length,
        0,
      );
      let imageRequested = false;
      await desktop.route(diagramUrl, (route) => {
        imageRequested = true;
        return route.abort();
      });
      const { text } = await tap("Ok this issue?", "Ok", "Second words.", async (card, text) => {
        await approvalTitle(card, "issue", "Refund button");
        same(
          "400.marker.issue",
          "no publication mark is displayed on the card",
          marker.test(text),
          false,
        );
        same(
          "400.markdown",
          "issue preview renders the GitHub headings as Markdown",
          await card.getByRole("heading", { level: 2 }).allInnerTexts(),
          ["Wanted", "Done means"],
        );
        same(
          "400.markdown.table",
          "the issue preview keeps the published HTML table",
          await card.getByRole("cell", { name: "Refund button" }).count(),
          1,
        );
        same(
          "400.markdown.image",
          "the issue preview reads the image description without requesting it",
          [await card.getByText(diagramAlt, { exact: true }).count(), imageRequested],
          [1, false],
        );
        same(
          "400.copy.issue",
          "Copy preserves the exact publication text",
          (await clipboard(card)).endsWith(edited.publicBody),
          true,
        );
      });
      await desktop.unroute(diagramUrl);
      holds(
        "1a.6",
        "the card shows the edited words and the destination",
        text.includes("Second words.") &&
          text.includes(REPO.slug) &&
          !text.includes("First words."),
        text,
      );
      same("1a.7", "GitHub received nothing before the post", github.writes().length, 0);
      const posted = await until("the post", async () => {
        const reply = await ask(GH, { command: "issue.publishDraft", key: key(), draft: draft.id });
        return reply.ok ? reply.result : null;
      });
      one = posted.issue;
      const again = await must(GH, { command: "issue.publishDraft", key: key(), draft: draft.id });
      same("1a.8", "a second post returns the same receipt", again, posted);
      same(
        "1a.9",
        "GitHub got exactly one issue, by the builder, with the approved words",
        github.issues.map(({ title, body, user }) => [title, body, user.login]),
        [
          [
            "Refund button",
            `${editedBody}\n\n## Wanted\n\nA refund button\n\n## Done means\n\nIt refunds\n\n<!-- turnless-publication:${draft.id} -->`,
            BUILDER.login,
          ],
        ],
      );
      same(
        "1a.10",
        "the tracker item carries the GitHub number and stands at step 2 on the company owner",
        [posted.number, await step(one)],
        [
          github.issues[0].number,
          { index: 2, phase: "waiting", waitsOn: "you", back: 0, warnings: [] },
        ],
      );
    },
    () => accepted,
  );

  await part(
    "1b",
    "done means 1: the item and the Issues list show the steps",
    async () => {
      await stepPictures(one, 2);
      const text = await shown(one);
      const steps = SEVEN.map(({ name }, at) => `${at + 1}. ${name}`);
      holds(
        "1b.1",
        "item page (desktop): the workflow, its version, all seven steps in order, step 1 read from GitHub, who it waits on",
        text.includes("Issue to merge · version 1") &&
          steps.every((entry) => text.includes(entry)) &&
          text.includes("Read from GitHub") &&
          text.includes("2/7 Ask for approval · waits on you") &&
          text.includes("Later work is held at step 2."),
        text,
      );
      same(
        "1b.2",
        "item page: the current step is marked",
        await desktop
          .locator('ol[aria-label="Workflow steps"] li[aria-current="step"]')
          .innerText()
          .then((value) => value.split("\n")[0]),
        "2. Ask for approval",
      );
      note("1b.picture", "item page, desktop", await shot("item-step2-desktop"));
      const row = await listed(one);
      holds(
        "1b.3",
        "Issues list (desktop): 2/7 Ask for approval · waits on you",
        row.includes("2/7 Ask for approval · waits on you"),
        row,
      );
      note("1b.picture", "Issues list, desktop", await shot("list-step2-desktop"));
      const small = await shown(one, phone);
      holds(
        "1b.4",
        "item page (phone width): the same steps",
        steps.every((entry) => small.includes(entry)) &&
          small.includes("2/7 Ask for approval · waits on you"),
        small,
      );
      note("1b.picture", "item page, phone width", await shot("item-step2-phone", phone));
      const smallRow = await listed(one, phone);
      holds(
        "1b.6",
        "Issues list (phone width): 2/7 Ask for approval · waits on you",
        smallRow.includes("2/7 Ask for approval · waits on you"),
        smallRow,
      );
      note("1b.picture", "Issues list, phone width", await shot("list-step2-phone", phone));
    },
    () => one,
  );

  const refusals = async (id, number, want) => {
    const work = {
      command: "task.assign",
      title: "Build it early",
      body: "Build it.",
      owner: CODER,
      summary: "Build it early.",
    };
    for (const [who, seat] of [
      ["the item owner", OWNER],
      ["an administrator", LEAD],
      ["another seat", CODER],
    ]) {
      await refused(
        `${id}.run.${seat}`,
        `agent.run on the item by ${who} is held`,
        seat,
        { command: "agent.run", skill: "walk-work", brief: "Build it early.", issue: number },
        want,
      );
      await refused(
        `${id}.task.${seat}`,
        `task.assign on the item by ${who} is held`,
        seat,
        { ...work, key: key(), id: `early-${key()}`, issue: number },
        want,
      );
      await refused(
        `${id}.todo.${seat}`,
        `todo.create on the item by ${who} is held`,
        seat,
        {
          command: "todo.create",
          key: key(),
          id: `todo-${key()}`,
          title: "Early?",
          ask: "Early?",
          issue: number,
        },
        want,
      );
    }
    for (const [who, seat] of [
      ["the item owner", OWNER],
      ["an administrator", LEAD],
    ])
      await refused(
        `${id}.close.${seat}`,
        `issue.close by ${who}`,
        seat,
        { command: "issue.close", key: key(), issue: number, body: "Done." },
        `Issue #${number} cannot close before its workflow finishes`,
      );
    const [card] = company.read(
      "SELECT t.id,t.version,json_extract(t.question,'$.id') AS question FROM turnless_tasks t JOIN turnless_issue_work w ON w.ref=t.id WHERE w.issue=? AND w.kind='todo' AND t.state='waiting'",
      number,
    );
    const { index } = await step(number);
    if (card)
      for (const [who, seat] of [
        ["the item owner", OWNER],
        ["an administrator", LEAD],
      ])
        await refused(
          `${id}.answer.${seat}`,
          `task.answer on its card by ${who}`,
          seat,
          {
            command: "task.answer",
            key: key(),
            id: card.id,
            expectedVersion: card.version,
            questionId: card.question,
            answer: "Ok",
          },
          `Only the company owner passes step ${index}.`,
        );
    return card;
  };
  const acts = async (id, number, want) => {
    for (const [command, text] of want) {
      await refused(
        `${id}.${command}`,
        `${command} off-step by the GitHub seat`,
        GH,
        { command, key: key(), issue: number },
        text,
      );
      await refused(
        `${id}.${command}.owner`,
        `${command} by the item owner, who is not the GitHub seat`,
        OWNER,
        { command, key: key(), issue: number },
        W.seat,
      );
      await refused(
        `${id}.${command}.lead`,
        `${command} by an administrator`,
        LEAD,
        { command, key: key(), issue: number },
        W.seat,
      );
    }
  };
  const ALL = [
    ["pr.open", W.open],
    ["pr.requestReviewer", W.request],
    ["pr.merge", W.merge],
  ];

  await part(
    "2a",
    "steps 2 and 3: work and acts are refused with the plan's words, for administrators too",
    async () => {
      const from = github.writes().length;
      company.branch("refund-button");
      same(
        "4.a2.button.create",
        "the Create PR button off-step (step 2)",
        said(await button.create()),
        `${W.open} Use issue #${one}.`,
      );
      await refusals("2.a2", one, W.step2("Refund button"));
      await acts("4.a2", one, ALL);
      await tap("Send this to the tech lead", "Sent", "", (card) =>
        approvalTitle(card, "send", "Refund button"),
      );
      await until("step 3", async () => (await step(one)).index === 3);
      await stepPictures(one, 3);
      await refusals("2.a3", one, W.step3("Refund button"));
      await acts("4.a3", one, ALL);
      same("2.a3.still", "GitHub received no change", github.writes().length, from);
      same("2.a3.step", "the item did not move", (await step(one)).index, 3);
      await must(OWNER, {
        command: "step.source",
        key: key(),
        issue: one,
        url: "https://example.test/lead-says-yes",
      });
      const started = company.peer().length;
      await tap("Did the tech lead say yes?", "Confirm", "", (card) =>
        approvalTitle(card, "lead", "Refund button"),
      );
      await until("step 4", async () => (await step(one)).index === 4);
      await stepPictures(one, 4);
      const run = await must(OWNER, {
        command: "agent.run",
        skill: "walk-work",
        brief: "Build the refund button now.",
        issue: one,
      });
      const turn = await until(
        "the run's first turn at the stand-in Codex",
        () =>
          company.turns(started).find(({ text }) => text.includes("Build the refund button now.")),
        { timeout: 90_000 },
      );
      holds(
        "2.a4",
        "after the yes the same agent.run is accepted and its first turn reaches its session",
        Boolean(run.runId),
        run,
      );
      holds(
        "2.a5",
        "its brief carries step 4",
        turn.text.includes("Step 4 of 7: Create PR."),
        turn.text.slice(0, 900),
      );
    },
    () => one,
  );

  await part(
    "2b",
    "done means 2: work handed out before the yes is held, then delivered after it",
    async () => {
      three = (await publish("Receipt page", "receipt-page", "Three steps")).issue;
      same("2.b1", "a three-step item starts working at step 1", await step(three), {
        index: 1,
        phase: "working",
        waitsOn: "the item owner",
        back: 0,
        warnings: [],
      });
      await stepPictures(three, 1, THREE, "short-step");
      const start = company.peer().length;
      const staying = await must(OWNER, {
        command: "agent.run",
        skill: "walk-work",
        brief: "STAYING HOLD-TURN Build the receipt page.",
        issue: three,
        stay: true,
      });
      const waiting = await must(OWNER, {
        command: "agent.run",
        skill: "walk-work",
        brief: "WAITING HOLD-TURN Ask one thing.",
        issue: three,
        stay: true,
      });
      const first = (mark) => company.turns(start).find(({ text }) => text.includes(mark));
      await until(
        "both runs' first turns",
        () => first("STAYING HOLD-TURN") && first("WAITING HOLD-TURN"),
        { timeout: 120_000 },
      );
      const stayTurn = first("STAYING HOLD-TURN");
      const waitTurn = first("WAITING HOLD-TURN");
      const session = (threadId) =>
        company.peer().findLast((entry) => entry.kind === "session" && entry.threadId === threadId);
      const { Seat } = await import("./seat.mjs");
      const waiter = session(waitTurn.threadId);
      const asked = await new Seat(waiter.url, waiter.token).call({
        command: "agent.wait",
        question: "Which colour?",
      });
      holds(
        "2.b2",
        "one run stays in its turn, one waits on an answer from its character",
        asked.ok,
        asked.ok ? asked.result : words(asked),
      );
      company.endTurn(waitTurn.turnId);
      // A task under the item that its owner is working on in a turn of its own.
      const currentFrom = company.peer().length;
      await must(LEAD, {
        command: "task.assign",
        key: key(),
        id: "receipt-current",
        title: "Check the paper",
        body: "CURRENT-TASK HOLD-TURN Check the paper.",
        owner: CODER,
        summary: "Check the paper.",
        issue: three,
      });
      const current = await until(
        "the coder's turn on its task",
        () =>
          company
            .turns(currentFrom)
            .find(({ character, text }) => character === CODER && text.includes("CURRENT-TASK")),
        { timeout: 90_000 },
      );
      // The item owner is in a turn of its own, so the task handed out now stays queued.
      const busyFrom = company.peer().length;
      await company.wake(OWNER, "HOLD-TURN Finish your own note first.");
      const busy = await until(
        "the owner's own turn",
        () =>
          company.turns(busyFrom).find(({ text }) => text.includes("Finish your own note first.")),
        { timeout: 60_000 },
      );
      await delay(2_000);
      const task = {
        command: "task.assign",
        key: key(),
        id: "receipt-task",
        title: "Write the receipt text",
        body: "TASK-BODY Write the receipt text.",
        owner: OWNER,
        summary: "Write the receipt text.",
        issue: three,
      };
      await must(LEAD, task);
      await must(OWNER, {
        command: "step.handIn",
        key: key(),
        issue: three,
        proof: "Built and checked.",
      });
      same(
        "2.b3",
        "step 1 handed in: the item waits at step 2 on the company owner",
        await step(three),
        { index: 2, phase: "waiting", waitsOn: "you", back: 0, warnings: [] },
      );
      const open = company.peer().length;
      await refusals("2.b4", three, W.step2("Receipt page"));
      await refused(
        "2.b5",
        "a child task that joins the item by its parent is held",
        LEAD,
        {
          command: "task.assign",
          key: key(),
          id: "receipt-child",
          title: "Child",
          body: "Child.",
          owner: CODER,
          summary: "Child.",
          parentId: "receipt-task",
        },
        W.step2("Receipt page"),
      );
      await refused(
        "2.b5.run",
        "agent.run that joins the item by the task being worked on is held",
        CODER,
        { command: "agent.run", skill: "walk-work", brief: "More paper." },
        W.step2("Receipt page"),
      );
      await refused(
        "2.b5.task",
        "task.assign that joins the item by the task being worked on is held",
        CODER,
        {
          command: "task.assign",
          key: key(),
          id: "receipt-joined",
          title: "Joined",
          body: "Joined.",
          owner: LEAD,
          summary: "Joined.",
        },
        W.step2("Receipt page"),
      );
      company.endTurn(current.turnId);
      const running = company
        .peer()
        .findLast((entry) => entry.kind === "turn" && entry.turnId === stayTurn.turnId);
      holds(
        "2.b6",
        "the run's turn that was already running is left to finish",
        Boolean(running) &&
          !company
            .peer()
            .some((entry) => entry.kind === "turn-end" && entry.turnId === stayTurn.turnId),
      );
      company.endTurn(stayTurn.turnId);
      const answer = await ask(OWNER, {
        command: "agent.answer",
        run: waiting.runId ?? waiting.id ?? waiting.run,
        answer: "ANSWER-GREEN Green.",
      });
      holds(
        "2.b7",
        "the character's answer to the waiting run is taken",
        answer.ok,
        answer.ok ? answer.result : words(answer),
      );
      company.endTurn(busy.turnId);
      const from = company.peer().length;
      await must(LEAD, {
        command: "issue.comment",
        key: key(),
        issue: three,
        body: "COMMENT-WAKE Any news?",
        needsAnswerNow: true,
      });
      const wake = await until(
        "the owner's next wake on the item",
        () =>
          company
            .turns(from)
            .find(({ character, text }) => character === OWNER && text.includes("COMMENT-WAKE")),
        { timeout: 150_000 },
      );
      holds(
        "2.b8",
        "the owner's next issue wake opens with the refusal words",
        wake.text.startsWith(`Turnless messages\n\n${W.step2("Receipt page")}\n\nIssue #`),
        wake.text.slice(-900),
      );
      // Two minutes of the delivery loop and the run sweep.
      await delay(120_000);
      const later = company.turns(open);
      same(
        "2.b9",
        "while held, neither run got another turn and the task was not delivered",
        {
          staying: later.filter(({ threadId }) => threadId === stayTurn.threadId).length,
          waiting: later.filter(({ threadId }) => threadId === waitTurn.threadId).length,
          task: later.filter(({ text }) => text.includes("TASK-BODY")).length,
        },
        { staying: 0, waiting: 0, task: 0 },
      );
      const lines = events(three, "step.refused").map(({ body }) => body);
      holds(
        "2.b10",
        "the item records held at step 2 with the step named, for the runs and the task",
        lines.length >= 3 &&
          lines.every((body) => body === "held at step 2: waits on the company owner"),
        lines,
      );
      await shown(three);
      const page = (await desktop.locator("body").innerText())
        .split("\n")
        .filter((value) => value.includes("held at step 2"));
      holds(
        "2.b11",
        "the item page says held at step 2 beside the task and the runs",
        page.some((value) =>
          value.includes("Item Owner · held at step 2: waits on the company owner"),
        ),
        page,
      );
      note("2.picture", "held item, desktop", await shot("held-item-desktop"));
      const ended = company
        .read("SELECT run_id,ended_at FROM turnless_agent_runs")
        .filter(
          (row) =>
            row.ended_at !== null &&
            [staying, waiting].some((run) => JSON.stringify(run).includes(row.run_id)),
        );
      same("2.b13", "neither held run was stopped", ended, []);
      const yes = company.peer().length;
      await tap("Approve Say yes?", "Ok");
      await until("step 3", async () => (await step(three)).index === 3);
      const delivered = await until(
        "the task, after the yes",
        () => company.turns(yes).find(({ text }) => text.includes("TASK-BODY")),
        { timeout: 180_000 },
      );
      holds(
        "2.b14",
        "after the yes the held task is handed to its owner's session, with step 3 in its brief",
        delivered.character === OWNER && delivered.text.includes("Step 3 of 3: Ship."),
        delivered.text.slice(0, 700),
      );
      const resumed = await until(
        "both held runs, after the yes",
        () => {
          const turns = company.turns(yes);
          return (
            [stayTurn, waitTurn].every(({ threadId }) =>
              turns.some((turn) => turn.threadId === threadId),
            ) && turns
          );
        },
        { timeout: 180_000 },
      );
      holds(
        "2.b15",
        "after the yes both held runs are carried on, the waiting one with its answer",
        resumed.some(
          ({ threadId, text }) => threadId === waitTurn.threadId && text.includes("ANSWER-GREEN"),
        ),
        resumed
          .filter(({ threadId }) => [stayTurn.threadId, waitTurn.threadId].includes(threadId))
          .map(({ text }) => text.slice(0, 300)),
      );
      await must(OWNER, {
        command: "agent.run",
        skill: "walk-work",
        brief: "NEW-RUN Ship it.",
        issue: three,
      });
      const fresh = await until(
        "a new run",
        () => company.turns(yes).find(({ text }) => text.includes("NEW-RUN")),
        { timeout: 90_000 },
      );
      holds("2.b16", "a new agent.run starts after the yes", Boolean(fresh));
      holds(
        "2.b17",
        "its brief carries step 3",
        fresh.text.includes("Step 3 of 3: Ship."),
        fresh.text.slice(0, 900),
      );
    },
    () => accepted,
  );

  await part(
    "3b",
    "the reported slip: PR and request in one shell command while step 4 is unfinished and bot comments are open",
    async () => {
      early4 = await toStep("Gift card", "gift-card", 4);
      // GitHub dates to the whole second: keep the PR clear of step 3's own second.
      await delay(1_500);
      github.push("gift-card", head("d"));
      github.checks.set(head("d"), "SUCCESS");
      const opened = await curl(BUILDER, "POST", `/repos/${REPO.slug}/pulls`, {
        title: "Gift early",
        body: "From a shell",
        head: "gift-card",
        base: "main",
      });
      const number = opened.body.number;
      github.botThread(number);
      await curl(BUILDER, "POST", `/repos/${REPO.slug}/pulls/${number}/requested_reviewers`, {
        reviewers: [REVIEWER.login],
      });
      await read(early4);
      const state = await step(early4);
      same(
        "3b.1",
        "both are red, on the first read",
        [...state.warnings].sort(),
        [
          `PR #${number} opened outside the approved step`,
          `Reviewer requested on PR #${number} before step 5 passed`,
        ].sort(),
      );
      same("3b.2", "step 4 is not passed", [state.index, state.phase], [4, "working"]);
      for (const [size, page] of [
        ["desktop", desktop],
        ["phone", phone],
      ]) {
        await shown(early4, page);
        holds(
          `3b.item.${size}`,
          `item page (${size}) red`,
          (await red(page, `PR #${number} opened outside the approved step`)).red,
        );
        await listed(early4, page);
        holds(
          `3b.list.${size}`,
          `Issues list (${size}) red`,
          (await red(page, `PR #${number} opened outside the approved step`)).red,
        );
      }
      note(
        "3b.picture",
        "Issues list with both slips, desktop",
        await (async () => {
          await listed(early4);
          return shot("early4-list-desktop");
        })(),
      );
    },
    () => accepted,
  );

  await part(
    "4a",
    "step 4: pr.open opens only the approved revision, as the named GitHub seat",
    async () => {
      const branch = "refund-button";
      github.push(branch, head("a"));
      same(
        "4.a4.button.create",
        "the Create PR button at step 4, before the Ok, names the card, the command and the GitHub seat",
        said(await button.create()),
        `Step 4: approve this revision on the “Ok this PR?” card. GitHub seat ${BUILDER.login} opens it with pr.open on issue #${one}.`,
      );
      await refused(
        "4.a4.before",
        "pr.open before any hand-in",
        GH,
        { command: "pr.open", key: key(), issue: one },
        W.open,
      );
      await refused(
        "4.a4.request",
        "pr.requestReviewer at step 4",
        GH,
        { command: "pr.requestReviewer", key: key(), issue: one },
        W.request,
      );
      await refused(
        "4.a4.merge",
        "pr.merge at step 4",
        GH,
        { command: "pr.merge", key: key(), issue: one },
        W.merge,
      );
      await must(OWNER, {
        command: "step.handIn",
        key: key(),
        issue: one,
        proof: { title: "Add the refund button", body: "Adds it.", head: head("a") },
      });
      await refused(
        "4.a4.waiting",
        "pr.open before the Ok",
        GH,
        { command: "pr.open", key: key(), issue: one },
        W.open,
      );
      const { text, inspected } = await tap("Ok this PR?", "Ok", branch, async (card, text) => {
        await approvalTitle(card, "pr", "Refund button");
        same("400.marker.pr", "no PR mark is displayed on the card", marker.test(text), false);
        same(
          "400.changes.pr",
          "PR preview shows the plain repo and branch, short revision, and a changes link",
          [
            text.includes(`${REPO.slug} · ${branch}`),
            !text.includes(head("a")),
            await card
              .getByRole("link", { name: "View changes" })
              .getAttribute("href", { timeout: 1_000 })
              .catch(() => null),
          ],
          [true, true, `https://github.com/${REPO.slug}/compare/${head("a")}`],
        );
        return clipboard(card);
      });
      holds(
        "4.a4.card",
        "the card shows repository, branch, revision, title and description",
        [REPO.slug, branch, head("a").slice(0, 7), "Add the refund button", "Adds it."].every(
          (part) => text.includes(part),
        ) && inspected.includes(head("a")),
        text,
      );
      await until("the Ok to be recorded", async () => (await step(one)).waitsOn === BUILDER.login);
      same(
        "4.a4.button.approved",
        "the Create PR button at step 4, after the Ok",
        said(await button.create()),
        `Step 4: GitHub seat ${BUILDER.login} opens the approved revision with pr.open on issue #${one}.`,
      );
      await refused(
        "4.a4.owner",
        "pr.open by the item owner, after the Ok",
        OWNER,
        { command: "pr.open", key: key(), issue: one },
        W.seat,
      );
      github.push(branch, head("b"));
      await refused(
        "4.a4.moved",
        "pr.open after the branch moved",
        GH,
        { command: "pr.open", key: key(), issue: one },
        "Step 4: the source revision changed; get a fresh Ok.",
      );
      same(
        "4.a4.none",
        "no PR was opened",
        github.pulls.filter(({ head: at }) => at.ref === branch).length,
        0,
      );
      await must(OWNER, {
        command: "step.handIn",
        key: key(),
        issue: one,
        proof: { title: "Add the refund button", body: "Adds it.", head: head("b") },
      });
      await refused(
        "4.a4.fresh",
        "pr.open before the fresh Ok",
        GH,
        { command: "pr.open", key: key(), issue: one },
        W.open,
      );
      await tap("Ok this PR?", "Ok", head("b"));
      await until("the fresh Ok", async () => (await step(one)).waitsOn === BUILDER.login);
      pr = (await must(GH, { command: "pr.open", key: key(), issue: one })).number;
      const made = github.pull(pr);
      same(
        "4.a4.opened",
        "on-step pr.open works: one PR, by the builder, from the approved branch and revision, with nobody requested",
        [
          made.title,
          made.body.split("\n")[0],
          made.user.login,
          made.head,
          made.requested_reviewers,
        ],
        ["Add the refund button", "Adds it.", BUILDER.login, { ref: branch, sha: head("b") }, []],
      );
      same("4.a4.step", "the item is at step 5", (await step(one)).index, 5);
      await stepPictures(one, 5);
      same("4.a4.red", "the app's own PR is not marked red", (await step(one)).warnings, []);
    },
    () => one,
  );

  await part(
    "4b",
    "step 5: review is requested only with green checks and no open bot comment",
    async () => {
      const from = github.writes().length;
      github.checks.set(head("b"), "PENDING");
      await refused(
        "4.b.pending",
        "pr.requestReviewer while checks run",
        GH,
        { command: "pr.requestReviewer", key: key(), issue: one },
        W.checks,
      );
      github.checks.set(head("b"), "FAILURE");
      await read(one);
      await refused(
        "4.b.failed",
        "pr.requestReviewer on red checks",
        GH,
        { command: "pr.requestReviewer", key: key(), issue: one },
        W.checks,
      );
      same(
        "4.b.repair",
        "red checks wait on the item owner, with a repair task",
        [
          (await step(one)).waitsOn,
          company.read(
            "SELECT m.title,t.owner FROM turnless_tasks t JOIN messages m ON m.id=t.id WHERE t.id LIKE 'workflow-check-repair:%'",
          ),
        ],
        ["the item owner", [{ title: "Repair pull request checks", owner: OWNER }]],
      );
      github.checks.set(head("b"), "SUCCESS");
      const thread = github.botThread(pr);
      await refused(
        "4.b.thread",
        "pr.requestReviewer with an open bot comment",
        GH,
        { command: "pr.requestReviewer", key: key(), issue: one },
        W.threads,
      );
      same(
        "4.b.button.notready",
        "the request button on-step, not ready, names the step, the command and the GitHub seat",
        said(await button.request(pr)),
        `Step 5: once checks pass and review-bot comments are resolved, GitHub seat ${BUILDER.login} requests review with pr.requestReviewer on issue #${one}.`,
      );
      thread.isResolved = true;
      await read(one);
      same(
        "4.b.ready",
        "green and resolved: it waits on the named GitHub seat",
        (await step(one)).waitsOn,
        BUILDER.login,
      );
      same(
        "4.b.button.ready",
        "the request button on-step, ready",
        said(await button.request(pr)),
        `Step 5: GitHub seat ${BUILDER.login} requests review with pr.requestReviewer on issue #${one}.`,
      );
      same(
        "4.b.button.merge",
        "the merge button off-step at step 5",
        said(await button.merge(pr)),
        `${W.merge} Use issue #${one}.`,
      );
      await refused(
        "4.b.owner",
        "pr.requestReviewer by the item owner",
        OWNER,
        { command: "pr.requestReviewer", key: key(), issue: one },
        W.seat,
      );
      same("4.b.none", "GitHub received no change so far", github.writes().length, from);
      await must(GH, { command: "pr.requestReviewer", key: key(), issue: one });
      same(
        "4.b.requested",
        "on-step pr.requestReviewer works: the named reviewer, asked by the builder",
        github
          .pull(pr)
          .timeline.map(({ event, actor, requested_reviewer }) => [
            event,
            actor.login,
            requested_reviewer.login,
          ]),
        [["review_requested", BUILDER.login, REVIEWER.login]],
      );
      same(
        "4.b.step",
        "the item is at step 6 on the reviewer",
        [(await step(one)).index, (await step(one)).waitsOn],
        [6, "the reviewer"],
      );
    },
    () => pr,
  );

  await part(
    "4c",
    "step 6: only the named reviewer's current approval moves it; changes requested go back",
    async () => {
      await stepPictures(one, 6);
      await refused(
        "4.c.merge",
        "pr.merge at step 6",
        GH,
        { command: "pr.merge", key: key(), issue: one },
        W.merge,
      );
      same(
        "4.c.button.request",
        "the request button off-step at step 6",
        said(await button.request(pr)),
        `${W.request} Use issue #${one}.`,
      );
      await delay(1_200);
      github.review(pr, OTHER.login, "APPROVED");
      await read(one);
      same("4.c.other", "another reviewer's approval leaves step 6", (await step(one)).index, 6);
      github.review(pr, REVIEWER.login, "CHANGES_REQUESTED", "Please round down.", ["Here too."]);
      await read(one);
      const back = await step(one);
      same(
        "4.c.back",
        "the named reviewer's no goes back to step 5, counted once",
        [back.index, back.back],
        [5, 1],
      );
      const tasks = company.read(
        "SELECT id,owner FROM turnless_tasks WHERE id LIKE 'workflow-rework:%'",
      );
      const rework = JSON.stringify(
        await Promise.all(tasks.map(({ id }) => must(OWNER, { command: "read", id }))),
      );
      holds(
        "4.c.task",
        "one task carries both remarks to the item owner",
        tasks.length === 1 &&
          tasks[0].owner === OWNER &&
          rework.includes("Please round down.") &&
          rework.includes("Here too."),
        rework,
      );
      const row = await listed(one);
      holds(
        "4.c.list",
        "the Issues list says went back 1 time",
        row.includes("went back 1 time"),
        row,
      );
      note("4.picture", "Issues list, went back", await shot("list-went-back-desktop"));
      const before = github.writes().length;
      const again = await ask(GH, { command: "pr.requestReviewer", key: key(), issue: one });
      same(
        "4.c.same",
        "review cannot be asked again on the refused revision",
        words(again),
        "Step 5 needs a fresh pull request revision.",
      );
      same("4.c.same.none", "GitHub received no change", github.writes().length, before);
      github.push("refund-button", head("e"));
      github.checks.set(head("e"), "SUCCESS");
      await read(one);
      await until(
        "the new revision to be ready",
        async () => {
          await read(one);
          return (await step(one)).waitsOn === BUILDER.login;
        },
        { timeout: 30_000, every: 1_000 },
      );
      await must(GH, { command: "pr.requestReviewer", key: key(), issue: one });
      await delay(1_200);
      github.review(pr, REVIEWER.login, "APPROVED");
      await read(one);
      same(
        "4.c.approved",
        "the named reviewer's approval of the new revision moves it to step 7 on the company owner",
        [(await step(one)).index, (await step(one)).waitsOn],
        [7, "you"],
      );
      await stepPictures(one, 7);
      same("4.c.red", "nothing on this item is red", (await step(one)).warnings, []);
    },
    () => pr,
  );

  await part(
    "4u",
    "a pull request that has nothing to do with the item, in the same repository, while the item is at step 7",
    async () => {
      const unrelated = async (branch, letter) => {
        github.push(branch, head(letter));
        return (
          await curl(OTHER, "POST", `/repos/${REPO.slug}/pulls`, {
            title: branch,
            body: "Not the item's",
            head: branch,
            base: "main",
          })
        ).body.number;
      };
      const readable = await unrelated("typo-fix", "1");
      same(
        "4u.read.request",
        "GitHub reads fine: request review on the unrelated PR is not refused",
        [said(await button.request(readable)), github.pull(readable).requested_reviewers],
        ["(done)", [{ login: REVIEWER.login }]],
      );
      same(
        "4u.read.merge",
        "GitHub reads fine: merge of the unrelated PR is not refused",
        [said(await button.merge(readable)), github.pull(readable).merged_by],
        ["(done)", { login: OTHER.login }],
      );
      const dark = await unrelated("colour-fix", "2");
      github.unreadable.add(BUILDER.login);
      try {
        same(
          "4u.dark.request",
          "the workflow's login cannot read GitHub: request review on the unrelated PR is not refused",
          [said(await button.request(dark)), github.pull(dark).requested_reviewers],
          ["(done)", [{ login: REVIEWER.login }]],
        );
        same(
          "4u.dark.merge",
          "the workflow's login cannot read GitHub: merge of the unrelated PR is not refused",
          [said(await button.merge(dark)), github.pull(dark).merged_by],
          ["(done)", { login: OTHER.login }],
        );
        note(
          "4u.dark.picture",
          "the Issues list then",
          await (async () => {
            await listed(one);
            return shot("unreadable-list-desktop");
          })(),
        );
        same(
          "4u.dark.own.merge",
          "the item's own PR keeps its refusal while GitHub cannot be read (merge)",
          said(await button.merge(pr)),
          `Step 7: approve this revision on the Merge card. GitHub seat ${BUILDER.login} merges it with pr.merge on issue #${one}.`,
        );
        same(
          "4u.dark.own.request",
          "the item's own PR keeps its refusal while GitHub cannot be read (request)",
          said(await button.request(pr)),
          `${W.request} Use issue #${one}.`,
        );
        const branchPull = github.pulls.find(({ head: at }) => at.ref === "gift-card").number;
        note(
          "4u.dark.early",
          "the other item's early PR (its branch, not yet bound) while GitHub cannot be read: merge",
          said(await button.merge(branchPull)),
        );
        same(
          "4u.dark.early.unmerged",
          "that early PR was not merged",
          github.pull(branchPull).merged_at,
          null,
        );
      } finally {
        github.unreadable.clear();
      }
    },
    () => pr,
  );

  await part(
    "4d",
    "step 7: the Merge tap, then a GitHub seat that is not the item owner merges exactly that revision",
    async () => {
      const branch = github.pull(pr).head.ref;
      await refused(
        "4.d.before",
        "pr.merge before the tap",
        GH,
        { command: "pr.merge", key: key(), issue: one },
        W.merge,
      );
      same(
        "4.d.button.before",
        "the merge button on-step, before the tap, names the card, the command and the seat",
        said(await button.merge(pr)),
        `Step 7: approve this revision on the Merge card. GitHub seat ${BUILDER.login} merges it with pr.merge on issue #${one}.`,
      );
      await tap("Merge Refund button?", "Not yet");
      await delay(3_000);
      same(
        "4.d.notyet",
        "Not yet keeps step 7 waiting and merges nothing",
        [await step(one).then(({ index, phase }) => [index, phase]), github.pull(pr).merged_at],
        [[7, "waiting"], null],
      );
      await refused(
        "4.d.notyet.merge",
        "pr.merge after Not yet",
        GH,
        { command: "pr.merge", key: key(), issue: one },
        W.merge,
      );
      const { text, inspected } = await tap(
        "Merge Refund button?",
        "Merge",
        "",
        async (card, text) => {
          await approvalTitle(card, "merge", "Refund button");
          same(
            "400.changes.merge",
            "Merge preview shows the plain repo and branch, short revision, and a changes link",
            [
              text.includes(`${REPO.slug} · ${branch}`),
              !text.includes(head("e")),
              await card
                .getByRole("link", { name: "View changes" })
                .getAttribute("href", { timeout: 1_000 })
                .catch(() => null),
            ],
            [true, true, `https://github.com/${REPO.slug}/pull/${pr}/files`],
          );
          return clipboard(card);
        },
      );
      holds(
        "4.d.card",
        "the Merge card shows the PR, the revision and who merges",
        text.includes(`PR #${pr}`) &&
          text.includes(head("e").slice(0, 7)) &&
          inspected.includes(head("e")) &&
          text.includes(`${BUILDER.login} merges this revision.`),
        text,
      );
      await until("the tap", async () => (await step(one)).phase === "working");
      const page = await shown(one);
      holds(
        "4.d.working",
        "the item page says Working · merging that revision",
        page.includes(`Working · merging ${head("e").slice(0, 7)}`),
        page,
      );
      same(
        "4.d.button.after",
        "the merge button after the tap still refuses and names the command and seat",
        said(await button.merge(pr)),
        `Step 7: GitHub seat ${BUILDER.login} merges this revision with pr.merge on issue #${one}.`,
      );
      await refused(
        "4.d.owner",
        "pr.merge by the item owner",
        OWNER,
        { command: "pr.merge", key: key(), issue: one },
        W.seat,
      );
      await refused(
        "4.d.lead",
        "pr.merge by an administrator",
        LEAD,
        { command: "pr.merge", key: key(), issue: one },
        W.seat,
      );
      const before = github.calls.length;
      const merged = await must(GH, { command: "pr.merge", key: key(), issue: one });
      same(
        "4.d.merged",
        "the GitHub seat's pr.merge merges once, with the approved revision, as the builder",
        [
          merged.merged,
          github
            .writes(before)
            .map(({ login, method, path: route, body, status }) => [
              login,
              method,
              route,
              body.sha,
              status,
            ]),
          github.pull(pr).merged_by,
        ],
        [
          true,
          [[BUILDER.login, "PUT", `/repos/${REPO.slug}/pulls/${pr}/merge`, head("e"), 200]],
          { login: BUILDER.login },
        ],
      );
      const again = await must(GH, { command: "pr.merge", key: key(), issue: one });
      same(
        "4.d.replay",
        "a second pr.merge returns the same result and merges nothing more",
        [again, github.writes(before).length],
        [merged, 1],
      );
      await refused(
        "4.d.close",
        "the item cannot close before its result is handed in",
        LEAD,
        { command: "issue.close", key: key(), issue: one, body: "Done." },
        `Issue #${one} cannot close before its workflow finishes`,
      );
      const [report] = company.read(
        "SELECT t.owner,m.title FROM turnless_tasks t JOIN messages m ON m.id=t.id WHERE t.id LIKE 'workflow-merge-result:%'",
      );
      same("4.d.report", "the result goes to the item owner, who is not the GitHub seat", report, {
        owner: OWNER,
        title: "Report the merge result",
      });
      await must(OWNER, {
        command: "step.handIn",
        key: key(),
        issue: one,
        proof: "Merged and reported.",
      });
      same(
        "4.d.complete",
        "the hand-in completes the workflow",
        (await step(one)).phase,
        "complete",
      );
      const gh = NodeFS.readFileSync(company.ghLog, "utf8")
        .split("\n")
        .filter((value) =>
          new RegExp(
            `^pr create .*--head \\S*refund-button|^pr (merge|ready|close|reopen|edit) ${pr} |^api --method \\S+ .*/pulls/${pr}/`,
          ).test(value),
        );
      same("4.d.gh", "through all of this the app's buttons sent no change through gh", gh, []);
      await shown(one);
      note("4.picture", "finished item, desktop", await shot("item-complete-desktop"));
      await shown(one, phone);
      note("4.picture", "finished item, phone width", await shot("item-complete-phone", phone));
    },
    () => pr,
  );

  await part(
    "4e",
    "an early merge from a shell at step 7",
    async () => {
      outside = await toStep("Tax line", "tax-line", 7, head("f"));
      await until("step 7", async () => (await step(outside)).index === 7);
      const pull = github.pulls.findLast(({ head: at }) => at.ref === "tax-line").number;
      const merged = await curl(REVIEWER, "PUT", `/repos/${REPO.slug}/pulls/${pull}/merge`, {
        sha: head("f"),
      });
      same("3c.1", "GitHub took the shell's merge", merged.status, 200);
      await read(outside);
      const state = await step(outside);
      same(
        "3c.2",
        "red, still at step 7, not complete",
        [state.warnings, state.index, state.phase],
        [["Merged outside the approved step"], 7, "waiting"],
      );
      for (const [size, page] of [
        ["desktop", desktop],
        ["phone", phone],
      ]) {
        await shown(outside, page);
        holds(
          `3c.item.${size}`,
          `item page (${size}) red`,
          (await red(page, "Merged outside the approved step")).red,
        );
        note("3c.picture", `item page, ${size}`, await shot(`outside-merge-item-${size}`, page));
        await listed(outside, page);
        holds(
          `3c.list.${size}`,
          `Issues list (${size}) red`,
          (await red(page, "Merged outside the approved step")).red,
        );
      }
      await refused(
        "3c.3",
        "pr.merge stays refused",
        GH,
        { command: "pr.merge", key: key(), issue: outside },
        W.merge,
      );
      same(
        "3c.4",
        "the merge button names the recorded outcome",
        said(await button.merge(pull)),
        `Step 7: the workflow recorded a merge outcome. See issue #${outside}.`,
      );
      await refused(
        "3c.5",
        "issue.close stays refused",
        LEAD,
        { command: "issue.close", key: key(), issue: outside, body: "Done." },
        `Issue #${outside} cannot close before its workflow finishes`,
      );
    },
    () => accepted,
  );

  await part(
    "3a",
    "done means 3: an early PR and review request from a shell, while the item is at step 2",
    async () => {
      early2 = await toStep(COUPON_TITLES[0], "coupon-field", 2);
      wrong = await toStep(COUPON_TITLES[1], "coupon-label", 2);
      await desktop.goto(`${company.base}/inbox`);
      const same2 = inboxCards(desktop).filter({ hasText: "to the tech lead" });
      await until("both cards", async () => (await same2.count()) === 2);
      const buttons = same2.getByRole("button");
      const labelsSettled = async (controls) =>
        (await controls.count()) === 6 &&
        (await controls.evaluateAll((nodes) =>
          nodes.every((button) =>
            button
              .getAnimations({ subtree: true })
              .every((animation) => animation.playState !== "running"),
          ),
        ));
      await until("settled choices on both cards", () => labelsSettled(buttons));
      const texts = await same2.allInnerTexts();
      holds(
        "card.two",
        `two items' cards at the same step can be told apart (${await shot("two-cards")})`,
        texts[0] !== texts[1],
        texts,
      );
      const buttonWords = (controls) =>
        controls.evaluateAll((nodes) =>
          nodes.map((button) => {
            const label = button.querySelector("span") ?? button;
            return label.checkVisibility({ opacityProperty: true, visibilityProperty: true })
              ? button.innerText
              : "";
          }),
        );
      const expectedWords = ["Copy", "Sent", "Send back", "Copy", "Sent", "Send back"];
      same(
        "400.buttons.settled",
        "both cards have visible Copy, Sent and Send back labels",
        await buttonWords(buttons),
        expectedWords,
      );
      same(
        "400.buttons.initial",
        "idle labels have no fade from invisible on first paint",
        await buttons.evaluateAll((nodes) =>
          nodes.every((button) =>
            [...button.children].every((child) => getComputedStyle(child).animationName === "none"),
          ),
        ),
        true,
      );
      await phone.goto(`${company.base}/inbox`);
      const phoneCards = inboxCards(phone).filter({ hasText: "to the tech lead" });
      await until("both phone cards", async () => (await phoneCards.count()) === 2);
      const phoneButtons = phoneCards.getByRole("button");
      await until("settled phone choices", () => labelsSettled(phoneButtons));
      const phoneTitles = await phoneCards.locator("p:first-child").evaluateAll((nodes) =>
        nodes.map((node) => ({
          title: node.innerText,
          fits: node.scrollWidth <= node.clientWidth,
        })),
      );
      holds(
        "400.title.phone",
        `each long title and its action fit at 390 px (${await shot("two-cards-phone", phone)})`,
        COUPON_TITLES.every((title) =>
          phoneTitles.some((row) => row.fits && row.title === `${title} — Send to the tech lead.`),
        ),
        phoneTitles,
      );
      same(
        "400.buttons.phone",
        "both phone cards have visible Copy, Sent and Send back labels",
        await buttonWords(phoneButtons),
        expectedWords,
      );
      github.push("coupon-field", head("c"));
      const before = await step(early2);
      const opened = await curl(BUILDER, "POST", `/repos/${REPO.slug}/pulls`, {
        title: "Coupon early",
        body: "From a shell",
        head: "coupon-field",
        base: "main",
      });
      const number = opened.body.number;
      const asked = await curl(
        BUILDER,
        "POST",
        `/repos/${REPO.slug}/pulls/${number}/requested_reviewers`,
        { reviewers: [REVIEWER.login] },
      );
      same(
        "3a.1",
        "GitHub took the shell's PR and review request",
        [opened.status, asked.status],
        [201, 201],
      );
      github.review(number, REVIEWER.login, "APPROVED");
      const want = [
        `PR #${number} opened before step 3 passed`,
        `Reviewer requested on PR #${number} before step 5 passed`,
      ];
      const found = await until(
        "the app's own read, with no seat asking",
        async () => {
          const { warnings } = await step(early2);
          return warnings.length >= 2 && warnings;
        },
        { timeout: 180_000, every: 2_000 },
      );
      same(
        "3a.2",
        "the app's own read finds both, with the words",
        [...found].sort(),
        [...want].sort(),
      );
      const after = await step(early2);
      same(
        "3a.3",
        "nothing moved: same step, same phase",
        [after.index, after.phase, after.waitsOn],
        [before.index, before.phase, before.waitsOn],
      );
      for (const [size, page] of [
        ["desktop", desktop],
        ["phone", phone],
      ]) {
        await shown(early2, page);
        for (const text of want) {
          const colour = await red(page, text);
          holds(`3a.item.${size}`, `item page (${size}) shows in red: ${text}`, colour.red, colour);
        }
        note("3a.picture", `item page, ${size}`, await shot(`early-item-${size}`, page));
        await listed(early2, page);
        for (const text of want) {
          const colour = await red(page, text);
          holds(
            `3a.list.${size}`,
            `Issues list (${size}) shows in red: ${text}`,
            colour.red,
            colour,
          );
        }
        note("3a.picture", `Issues list, ${size}`, await shot(`early-list-${size}`, page));
      }
      await read(early2);
      same(
        "3a.4",
        "a second read adds no repeat and moves nothing",
        [(await step(early2)).warnings.length, (await step(early2)).index],
        [2, 2],
      );
      await refused(
        "3a.5",
        "pr.open stays refused",
        GH,
        { command: "pr.open", key: key(), issue: early2 },
        W.open,
      );
      same(
        "3a.6",
        "the buttons on the early PR keep refusing: merge, off-step",
        said(await button.merge(number)),
        `${W.merge} Use issue #${early2}.`,
      );
      same(
        "3a.7",
        "the buttons on the early PR keep refusing: request review, off-step",
        said(await button.request(number)),
        `${W.request} Use issue #${early2}.`,
      );
    },
    () => accepted,
  );

  await part(
    "5",
    "the exit for a wrongly held item: a plain issue, named on the work, on a new branch",
    async () => {
      for (const { id } of company.seats) await clear(id);
      const before = await step(wrong);
      same("5.held", "the item is held at step 2", [before.index, before.phase], [2, "waiting"]);
      await refused(
        "5.held.task",
        "a task that names the held item is refused",
        OWNER,
        {
          command: "task.assign",
          key: key(),
          id: "wrong-task",
          title: "Label",
          body: "Label.",
          owner: CODER,
          summary: "Label.",
          issue: wrong,
        },
        W.step2(COUPON_TITLES[1]),
      );
      await refused(
        "5.held.run",
        "an agent.run that names the held item is refused",
        OWNER,
        { command: "agent.run", skill: "walk-work", brief: "Label.", issue: wrong },
        W.step2(COUPON_TITLES[1]),
      );
      company.branch("coupon-label");
      same(
        "5.held.branch",
        "Create PR on the held item's own branch is refused",
        said(await button.create()),
        `${W.open} Use issue #${wrong}.`,
      );
      const opened = await ask(OWNER, {
        command: "issue.open",
        key: key(),
        title: "Coupon label, plain",
        body: "The label, without a workflow.",
        owner: OWNER,
      });
      holds(
        "5.open",
        "the item's owner opens a plain issue for itself, with no workflow",
        opened.ok,
        opened.ok ? opened.result : words(opened),
      );
      const plain = opened.ok
        ? opened.result.number
        : (
            await must(OWNER, {
              command: "issue.open",
              key: key(),
              title: "Coupon label, plain",
              body: "The label, without a workflow.",
            })
          ).number;
      const from = company.peer().length;
      const task = await ask(OWNER, {
        command: "task.assign",
        key: key(),
        id: "plain-task",
        title: "Plain label",
        body: "PLAIN-TASK Do the label.",
        owner: CODER,
        summary: "Do the label.",
        issue: plain,
      });
      holds(
        "5.task",
        "task.assign that names the plain issue is accepted",
        task.ok,
        task.ok ? "(accepted)" : words(task),
      );
      const run = await ask(OWNER, {
        command: "agent.run",
        skill: "walk-work",
        brief: "PLAIN-RUN Do the label.",
        issue: plain,
      });
      holds(
        "5.run",
        "agent.run that names the plain issue is accepted",
        run.ok,
        run.ok ? run.result : words(run),
      );
      const other = await ask(LEAD, {
        command: "task.assign",
        key: key(),
        id: "other-task",
        title: "Other work",
        body: "OTHER-WORK Something else.",
        owner: OWNER,
        summary: "Something else.",
      });
      holds(
        "5.other",
        "the seat's other work is accepted",
        other.ok,
        other.ok ? "(accepted)" : words(other),
      );
      for (const [id, what, mark, seat] of [
        ["5.task.delivered", "the task is delivered", "PLAIN-TASK", CODER],
        ["5.run.delivered", "the run starts", "PLAIN-RUN", OWNER],
        ["5.other.delivered", "the item owner's other work is delivered", "OTHER-WORK", OWNER],
      ]) {
        const turn = await until(
          what,
          () => company.turns(from).find(({ text }) => text.includes(mark)),
          { timeout: 120_000 },
        ).catch(() => null);
        holds(
          id,
          `${what} to its session`,
          turn?.character === seat,
          turn?.text.slice(0, 160) ?? "(not delivered in 120 s)",
        );
      }
      company.branch("coupon-plain");
      github.push("coupon-plain", head("9"));
      const made = said(await button.create());
      const pull = github.pulls.find(({ head: at }) => at.ref === "coupon-plain");
      same(
        "5.pr",
        "the app's Create PR button opens a PR from the new branch",
        [made, pull?.state, pull?.user.login],
        ["(done)", "open", OTHER.login],
      );
      if (pull) {
        same(
          "5.pr.request",
          "and review can be requested on it",
          said(await button.request(pull.number)),
          "(done)",
        );
        same(
          "5.pr.merge",
          "and it merges",
          [said(await button.merge(pull.number)), Boolean(pull.merged_at)],
          ["(done)", true],
        );
      }
      await read(wrong);
      same("5.still", "the held item stays held, with nothing red", await step(wrong), before);
      await refused(
        "5.still.pr",
        "pr.open on the held item stays refused",
        GH,
        { command: "pr.open", key: key(), issue: wrong },
        W.open,
      );
      for (const [size, page] of [
        ["desktop", desktop],
        ["phone", phone],
      ]) {
        await shown(wrong, page);
        note("5.picture", `the held item, ${size}`, await shot(`exit-held-item-${size}`, page));
        await page.goto(`${company.base}/issues/${plain}`);
        await page.getByText("Coupon label, plain").first().waitFor({ timeout: 30_000 });
        await delay(2_000);
        note("5.picture", `the plain issue, ${size}`, await shot(`exit-plain-item-${size}`, page));
        await listed(wrong, page);
        note("5.picture", `the Issues list, ${size}`, await shot(`exit-list-${size}`, page));
      }
    },
    () => wrong,
  );
} catch (error) {
  record({
    id: "0.stopped",
    what: "the walk stopped",
    state: "FAIL",
    got: error.stack?.split("\n").slice(0, 5).join(" "),
  });
} finally {
  await finish();
}

async function finish() {
  const soon = (promise) => Promise.race([Promise.resolve(promise).catch(() => {}), delay(15_000)]);
  await soon(browser?.close());
  await soon(company.stop());
  await soon(github.close());
  company.vaultServer?.close();
  const clean = (text) =>
    text
      .replaceAll(/made-up-[a-z]+-token/g, "(token)")
      .replace(/"token":"[^"]+"/g, '"token":"(token)"');
  NodeFS.writeFileSync(
    NodePath.join(out, "github-calls.jsonl"),
    clean(github.calls.map((entry) => JSON.stringify(entry)).join("\n")),
  );
  NodeFS.writeFileSync(
    NodePath.join(out, "peer.jsonl"),
    clean(
      company
        .peer()
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    ),
  );
  if (NodeFS.existsSync(company.ghLog ?? ""))
    NodeFS.copyFileSync(company.ghLog, NodePath.join(out, "gh-calls.txt"));
  if (NodeFS.existsSync(NodePath.join(dir, "server.log")))
    NodeFS.writeFileSync(
      NodePath.join(out, "server.log.txt"),
      NodeFS.readFileSync(NodePath.join(dir, "server.log"), "utf8").slice(-2_000_000),
    );
  const count = (state) => results.filter((entry) => entry.state === state).length;
  const total = `${count("PASS")} passed, ${count("FAIL")} failed`;
  NodeFS.appendFileSync(NodePath.join(out, "results.txt"), `TOTAL ${total}\n`);
  NodeFS.writeFileSync(NodePath.join(out, "results.json"), JSON.stringify(results, null, 1));
  console.log(`TOTAL ${total}`);
  process.exit(count("FAIL") ? 1 : 0);
}
