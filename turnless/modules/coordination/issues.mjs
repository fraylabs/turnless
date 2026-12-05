// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Company-wide issues. A lead (one configured seat) assigns each issue to one
// owner, who chases it to done. The adapter supplies the actor, the lead and the
// roster administrators; callers never supply them as command input.
import * as NodeCrypto from "node:crypto";
import { actorTitle } from "./actor-title.mjs";
import { isRosterAdministrator } from "./roster.mjs";
import { isArchivedActor, messageRecipient, queueMessage } from "./messages.mjs";
import {
  itemTimeline,
  itemWork,
  itemWorkCounts,
  shortLine,
  workOpen,
} from "./issue-timeline.mjs";
import { holdStagedNotice } from "./ephemeral-workers.mjs";
import { itemReceipts } from "./step-receipts.mjs";

import {
  recordStep,
  workflowHold,
  workflowRepairTask,
  workflowRunRepairFrom,
  workflowState,
  workflowViews,
} from "./workflow-steps.mjs";

export const ISSUE_WAKE_PREFIX = "turnless-issue-wake:";
const CONTEXT_LIMIT = 20000;

export function installIssueSchema(store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS turnless_issues (
      number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
      opener TEXT NOT NULL, opener_name TEXT NOT NULL, opener_project TEXT NOT NULL,
      owner TEXT, owner_seat TEXT, owner_name TEXT, owner_project TEXT,
      rank INTEGER, state TEXT NOT NULL CHECK(state IN ('open','closed')),
      duplicate_of INTEGER, opened_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      closed_at TEXT, closed_by TEXT);
    CREATE TABLE IF NOT EXISTS turnless_issue_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      issue INTEGER NOT NULL REFERENCES turnless_issues(number),
      kind TEXT NOT NULL CHECK(kind IN ('comment','assign','close','reopen','duplicate')),
      actor TEXT NOT NULL, actor_name TEXT NOT NULL, body TEXT NOT NULL,
      data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS turnless_issue_events_issue ON turnless_issue_events(issue,sequence);
  `);
  // Items grow from issues: additive columns only, so every existing issue keeps
  // its number, comments and history.
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS turnless_outcomes (
      number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL, title TEXT NOT NULL, measure TEXT NOT NULL,
      owner TEXT, owner_seat TEXT, owner_name TEXT, owner_project TEXT,
      state TEXT NOT NULL CHECK(state IN ('active','achieved','dropped')),
      created_by TEXT NOT NULL, created_by_name TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS turnless_issue_work (
      issue INTEGER NOT NULL REFERENCES turnless_issues(number),
      kind TEXT NOT NULL CHECK(kind IN ('task','todo','run','job')), ref TEXT NOT NULL,
      actor TEXT NOT NULL, via TEXT NOT NULL CHECK(via IN ('explicit','inherited')),
      linked_at TEXT NOT NULL, PRIMARY KEY(kind,ref));
    CREATE INDEX IF NOT EXISTS turnless_issue_work_issue ON turnless_issue_work(issue,linked_at);
    CREATE TABLE IF NOT EXISTS turnless_item_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      issue INTEGER, outcome INTEGER, kind TEXT NOT NULL,
      actor TEXT NOT NULL, actor_name TEXT NOT NULL, body TEXT NOT NULL,
      data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS turnless_item_events_issue ON turnless_item_events(issue,sequence);
    CREATE INDEX IF NOT EXISTS turnless_item_events_outcome ON turnless_item_events(outcome,sequence);
  `);
  for (const [table, columns] of ISSUE_COLUMNS) {
    const have = new Set(store.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [name, type] of columns)
      if (!have.has(name)) store.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}

// wanted / done_means: what the item should produce and how we know it did.
// outcome: the turnless_outcomes number it serves. method: a named, versioned
// way of working. open_digest: issue.open's input, so a replay stays exact
// after issue.update changes the title. opened_title keeps that first title
// when title is first edited, including for issues older than open_digest.
const ITEM_COLUMNS = [
  ["wanted", "TEXT"],
  ["done_means", "TEXT"],
  ["outcome", "INTEGER"],
  ["method_name", "TEXT"],
  ["method_version", "TEXT"],
  ["open_digest", "TEXT"],
  ["opened_title", "TEXT"],
];

const ISSUE_EVENTS = "turnless_issue_events";
const ITEM_EVENTS = "turnless_item_events";
const REQUEST_DIGEST_COLUMN = [["request_digest", "TEXT"]];
const ISSUE_COLUMNS = [
  ["turnless_issues", ITEM_COLUMNS],
  [ISSUE_EVENTS, REQUEST_DIGEST_COLUMN],
  [ITEM_EVENTS, REQUEST_DIGEST_COLUMN],
  ["turnless_outcomes", REQUEST_DIGEST_COLUMN],
];

const tableExists = (store, table) =>
  Boolean(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));

const hash = (value) => NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const issueWakeId = (eventId, actor) => `${ISSUE_WAKE_PREFIX}${hash([eventId, actor])}`;

function text(value, name, max) {
  if (typeof value !== "string" || !value.trim()) throw Error(`Issue ${name} is required`);
  if (value.length > max) throw Error(`Issue ${name} must be at most ${max} characters`);
  return value.trim();
}

function key(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 200)
    throw Error("Issue commands need a key (at most 200 characters) so retries are safe");
  return value;
}

// null clears an optional item field; undefined leaves it alone.
function optionalText(value, name, max) {
  if (value === undefined || value === null) return value;
  return text(value, name, max);
}

function methodOf(value) {
  if (value === undefined || value === null) return value;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => k !== "name" && k !== "version")
  )
    throw Error("Issue method must be {name, version}, or null to clear it");
  return { name: text(value.name, "method name", 200), version: text(value.version, "method version", 100) };
}

/** Finds an issue by 12, "12", "#12" or its full id. */
function findIssue(store, issue) {
  let row;
  if (Number.isSafeInteger(issue))
    row = store.db.prepare("SELECT * FROM turnless_issues WHERE number=?").get(issue);
  else if (typeof issue === "string" && /^#?\d+$/.test(issue.trim()))
    row = store.db
      .prepare("SELECT * FROM turnless_issues WHERE number=?")
      .get(Number(issue.trim().replace(/^#/, "")));
  else if (typeof issue === "string")
    row = store.db.prepare("SELECT * FROM turnless_issues WHERE id=?").get(issue.trim());
  if (!row) throw Error(`Issue ${JSON.stringify(issue)} not found`);
  return row;
}

/** Finds an outcome by 3, "3", "#3" or its full id. */
function findOutcome(store, outcome) {
  let row;
  if (Number.isSafeInteger(outcome))
    row = store.db.prepare("SELECT * FROM turnless_outcomes WHERE number=?").get(outcome);
  else if (typeof outcome === "string" && /^#?\d+$/.test(outcome.trim()))
    row = store.db
      .prepare("SELECT * FROM turnless_outcomes WHERE number=?")
      .get(Number(outcome.trim().replace(/^#/, "")));
  else if (typeof outcome === "string")
    row = store.db.prepare("SELECT * FROM turnless_outcomes WHERE id=?").get(outcome.trim());
  if (!row) throw Error(`Outcome ${JSON.stringify(outcome)} not found; see outcome.list`);
  return row;
}

// undefined: not given; null: none; else the outcome row (any state).
function outcomeRef(store, ref) {
  if (ref === undefined || ref === null) return ref;
  if (!tableExists(store, "turnless_outcomes")) installIssueSchema(store);
  return findOutcome(store, ref);
}

function requireActive(outcome) {
  if (outcome && outcome.state !== "active")
    throw Error(`Outcome #${outcome.number} is ${outcome.state}; set it active with outcome.update first`);
}

// Why messageRecipient refused the lead, in a few words (seat-facing refusals are cut at 300 characters).
function leadFault(message) {
  if (/on another Board/.test(message)) return "on another Board";
  if (/archived/.test(message)) return "archived";
  if (/not a Board member/.test(message)) return "not a Board member";
  if (/unknown member/.test(message)) return "unknown";
  if (/ambiguous/.test(message)) return "ambiguous";
  return "not reachable";
}

// The cause comes first and the whole text stays under 300 characters with real
// 36-character ids: a seat sees only the first 300 characters of a refusal.
function leadOf(store, principal) {
  const lead = principal.issueLead;
  const key = principal.issueLeadEntry ?? principal.sourceProjectId ?? principal.projectId;
  const entry = `"boards":{"${key}":"<seat id on this Board>"}`;
  if (lead === undefined)
    throw Error(`No issue lead for this Board: a roster administrator adds ${entry} in company/issues.json.`);
  try {
    return messageRecipient(store, principal, lead);
  } catch (cause) {
    const fault = leadFault(cause.message);
    throw Error(
      principal.issueLeadEntry === undefined
        ? `No issue lead for this Board: company/issues.json has no entry for it, and the default lead ${lead} is ${fault}. A roster administrator adds ${entry} there.`
        : `No issue lead for this Board: its boards entry names ${lead}, which is ${fault}. A roster administrator sets ${entry} in company/issues.json.`,
      { cause },
    );
  }
}

// An owned issue can be maintained by its owner on a Board with no lead.
function leadForIssueOwner(store, principal, issue) {
  return principal.issueLead === undefined && principal.actor === issue.owner
    ? null
    : leadOf(store, principal);
}

const isLead = (principal, lead) =>
  principal.actor === lead.actor || principal.nativeThreadId === lead.id;

/** Whether the caller is the seat selected by the issue lead settings. */
export const isConfiguredLead = (principal, lead) =>
  typeof lead === "string" && (principal.actor === lead || principal.nativeThreadId === lead);

function events(store, number) {
  return store.db
    .prepare("SELECT * FROM turnless_issue_events WHERE issue=? ORDER BY sequence")
    .all(number)
    .map((e) => ({
      ...e,
      actor_name: actorTitle(store, e.actor, { storedName: e.actor_name }),
      data: JSON.parse(e.data),
    }));
}

// New events compare the request before resolving recipients or checking state.
function keyedEvent(store, table, id, digest) {
  const saved = store.db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
  if (saved?.request_digest && saved.request_digest !== digest) throw keyConflict(table);
  return saved;
}

const keyConflict = (table) => Error(
  `${table === ISSUE_EVENTS ? "Issue key" : "Key"} conflicts with an earlier command; use a new key`,
);

// For events recorded before request digests, compare the saved display data.
function replay(saved, expected, table) {
  if (!saved) return false;
  if (saved.kind !== expected.kind || saved.body !== expected.body || saved.data !== expected.data)
    throw keyConflict(table);
  return true;
}

function addEvent(store, principal, issue, { id, kind, body, data, digest = null }) {
  const now = store.now();
  store.db
    .prepare(`INSERT INTO ${ISSUE_EVENTS}(id,issue,kind,actor,actor_name,body,data,created_at,request_digest)
      VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(id, issue, kind, principal.actor, actorTitle(store, principal.actor), body, data, now, digest);
  store.db.prepare("UPDATE turnless_issues SET updated_at=? WHERE number=?").run(now, issue);
}

function renderComments(list) {
  return list.map((e) => `${e.actor_name} (${e.kind}):\n${e.body}`);
}

// The issue's title, body and newest comments, bounded from the newest like
// meetings. Earlier comments stay readable through issue.read.
function issueContext(store, issue) {
  const item = [
    issue.wanted ? `Wanted: ${issue.wanted}` : "",
    issue.done_means ? `Done means: ${issue.done_means}` : "",
  ].filter(Boolean);
  const head = `Issue #${issue.number}: ${issue.title}\nOpened by ${actorTitle(store, issue.opener, { storedName: issue.opener_name })}\n\n${issue.body}${item.length ? `\n\n${item.join("\n")}` : ""}`;
  const rendered = renderComments(
    events(store, issue.number).filter((e) => e.kind === "comment" || e.kind === "close"),
  );
  let remaining = CONTEXT_LIMIT - head.length;
  const kept = [];
  for (let i = rendered.length - 1; i >= 0; i--) {
    if (rendered[i].length + 2 > remaining) break;
    kept.unshift(rendered[i]);
    remaining -= rendered[i].length + 2;
  }
  const omitted =
    kept.length < rendered.length ? `\n\n[earlier comments: issue.read #${issue.number}]` : "";
  const head2 = head.length > CONTEXT_LIMIT ? head.slice(0, CONTEXT_LIMIT - 100) + "…" : head;
  return `${head2}${omitted}${kept.length ? "\n\n" + kept.join("\n\n") : ""}`;
}

const ownerText = (n) =>
  `You own issue #${n}. Chase it to done yourself: reproduce, fix, get it installed, prove it in the real app, then issue.close with the proof. Don't split it across other coders; ask others for evidence with issue.comment.\nWrong issue or a duplicate? Say so with issue.comment; the lead reassigns.`;
const leadOpenText = (n) =>
  `New issue #${n} needs an owner: search issue.list for duplicates, then issue.assign {owner, rank} or issue.close as a duplicate naming the kept issue.`;

// One wake per recipient per event; never the actor; never the user; never an
// archived character (the wake would bounce as undeliverable).
function wake(
  store, principal, issue, eventId, recipients, body,
  { comment = false, short = comment, hold = false, urgent = false } = {},
) {
  const seen = new Set([principal.actor, "human:desktop"]);
  const title = `Issue #${issue.number}: ${issue.title}`;
  const wakeBody = short ? body : `${body}\n\n${issueContext(store, issue)}`;
  for (const recipient of recipients) {
    if (!recipient || seen.has(recipient.actor)) continue;
    seen.add(recipient.actor);
    if (isArchivedActor(store, principal, recipient.actor, recipient.projectId)) continue;
    const id = issueWakeId(eventId, recipient.actor);
    if (hold && recipient.actor === issue.owner && holdStagedNotice(store, {
      issue: issue.number, owner: recipient.actor, projectId: recipient.projectId,
      id, body: `${title} — ${actorTitle(store, principal.actor)}: ${body}`,
    })) continue;
    queueMessage(store, {
      id,
      title: comment ? title : title.slice(0, 200),
      body: wakeBody,
      author: principal.actor,
      recipient: recipient.actor,
      projectId: recipient.projectId,
      senderProjectId: principal.projectId,
      metadata: { issue: issue.number, ...(comment ? { wakeComment: true } : { wakeInstruction: body }) },
      urgent,
    });
  }
}

/** Read the latest issue state and identify pre-update comment wakes by their stable IDs. */
export function issueWakeSnapshot(store, issue, recipient, legacy) {
  const item = store.db
    .prepare("SELECT title,state FROM turnless_issues WHERE number=?")
    .get(issue);
  const comment = store.db.prepare(`SELECT actor_name,body FROM turnless_issue_events
    WHERE issue=? AND actor<>? AND kind IN ('comment','close') ORDER BY sequence DESC LIMIT 1`).get(issue, recipient);
  const legacyEvents = legacy
    ? store.db.prepare("SELECT id FROM turnless_issue_events WHERE issue=? AND kind='comment'").all(issue)
    : [];
  const legacyComments = new Set(legacyEvents.map(({ id }) => issueWakeId(id, recipient)));
  return { item, comment, legacyComments };
}

export function wakeWorkflowOwner(store, principal, issue, eventId, body) {
  wake(
    store,
    principal,
    issue,
    eventId,
    [{ actor: issue.owner, projectId: issue.owner_project }],
    body,
    { short: true, urgent: true },
  );
}

// The people an event on an issue should reach. If the owner or opener is
// archived and nobody else is left to hear of it, the lead is told instead,
// so an owned issue never goes quiet. `fellBack` marks that case. With
// `ownerOnly` (comments), only an archived owner triggers it: an owner's own
// progress comment must not ping the lead because the opener is gone.
function reach(store, principal, issue, candidates, { ownerOnly = false, lead } = {}) {
  const list = candidates.filter(Boolean);
  const live = list.filter(
    (r) => !isArchivedActor(store, principal, r.actor, r.projectId),
  );
  const heard = live.filter((r) => r.actor !== principal.actor && r.actor !== "human:desktop");
  const ownerGone =
    !ownerOnly || isArchivedActor(store, principal, issue.owner, issue.owner_project);
  if (issue.owner && ownerGone && live.length < list.length && !heard.length) {
    const fallback = lead === undefined ? leadOf(store, principal) : lead;
    if (fallback) return { recipients: [fallback], fellBack: true };
  }
  return { recipients: list, fellBack: false };
}
const archivedNote = (n) =>
  `The owner or opener of issue #${n} is archived, so this comes to you as lead: reassign it with issue.assign, or close it.\n`;

const ownerRecipient = (issue) =>
  issue.owner ? { actor: issue.owner, projectId: issue.owner_project } : null;
const openerRecipient = (issue) => ({ actor: issue.opener, projectId: issue.opener_project });

function ensureAuthor(store, principal) {
  if (principal.actor !== "human:desktop") return;
  store.register([{ id: principal.actor, title: actorTitle(store, principal.actor) }]);
}

export function openIssue(store, principal, input, onOpened) {
  requireWorkflowDraft(input);
  if (input.owner !== undefined && (typeof input.owner !== "string" || !input.owner.trim()))
    throw Error("issue.open owner must be a Board member id; leave it out to have the lead pick one");
  const title = text(input.title, "title", 200);
  const body = text(input.body, "body", 16000);
  const wanted = optionalText(input.wanted, "wanted", 4000) ?? null;
  const doneMeans = optionalText(input.doneMeans, "doneMeans", 4000) ?? null;
  const method = methodOf(input.method) ?? null;
  const id = `turnless-issue:${hash([principal.actor, "open", key(input.key)])}`;
  return store.tx(() => {
    const outcome = outcomeRef(store, input.outcome) ?? null;
    const digest = hash([
      title,
      body,
      wanted,
      doneMeans,
      outcome?.number ?? null,
      method,
      ...(input.owner === undefined ? [] : [input.owner.trim()]),
    ]);
    const existing = store.db.prepare("SELECT * FROM turnless_issues WHERE id=?").get(id);
    if (existing) {
      if (
        existing.open_digest
          ? existing.open_digest !== digest
          : (existing.opened_title ?? existing.title) !== title || existing.body !== body
      )
        throw Error("Issue key conflicts with an earlier command; use a new key");
      return readIssue(store, principal, existing.number);
    }
    requireActive(outcome);
    // A named owner (anyone on the Board, the opener included) owns the issue at
    // once and is the only one woken. With no owner the lead picks one.
    const owner =
      input.owner === undefined ? null : messageRecipient(store, principal, input.owner.trim());
    const lead = owner ? null : leadOf(store, principal);
    ensureAuthor(store, principal);
    const now = store.now();
    const { lastInsertRowid } = store.db
      .prepare(
        `INSERT INTO turnless_issues(id,project_id,title,body,opener,opener_name,opener_project,state,opened_at,updated_at,
          wanted,done_means,outcome,method_name,method_version,open_digest)
        VALUES(?,?,?,?,?,?,?,'open',?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        principal.projectId,
        title,
        body,
        principal.actor,
        actorTitle(store, principal.actor),
        principal.projectId,
        now,
        now,
        wanted,
        doneMeans,
        outcome?.number ?? null,
        method?.name ?? null,
        method?.version ?? null,
        digest,
      );
    const number = Number(lastInsertRowid);
    if (owner) {
      store.db
        .prepare(
          "UPDATE turnless_issues SET owner=?,owner_seat=?,owner_name=?,owner_project=? WHERE number=?",
        )
        .run(owner.actor, owner.id, owner.title, owner.projectId, number);
      addEvent(store, principal, number, {
        id: `${id}:owner`,
        kind: "assign",
        body: `assigned ${owner.title}`,
        data: JSON.stringify({ owner: owner.id }),
      });
      const opened = findIssue(store, number);
      onOpened?.(opened);
      wake(store, principal, opened, id, [owner], ownerText(number));
    } else {
      wake(store, principal, findIssue(store, number), id, [lead], leadOpenText(number));
    }
    return readIssue(store, principal, number);
  });
}

function addItemEvent(store, principal, { id, issue = null, outcome = null, kind, body, data, digest }) {
  const now = store.now();
  store.db
    .prepare(`INSERT INTO ${ITEM_EVENTS}(id,issue,outcome,kind,actor,actor_name,body,data,created_at,request_digest)
      VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run(id, issue, outcome, kind, principal.actor, actorTitle(store, principal.actor), body, data, now, digest);
  if (issue !== null)
    store.db.prepare("UPDATE turnless_issues SET updated_at=? WHERE number=?").run(now, issue);
  if (outcome !== null)
    store.db.prepare("UPDATE turnless_outcomes SET updated_at=? WHERE number=?").run(now, outcome);
}

/** issue.update: the item fields (title, wanted, doneMeans, outcome, method). */
function requireWorkflowDraft(input) {
  if (input.workflow !== undefined)
    throw Error("A workflow issue must enter through a private draft");
}

function updateIssue(store, principal, input) {
  requireWorkflowDraft(input);
  const changes = {};
  if (input.title !== undefined) changes.title = text(input.title, "title", 200);
  if (input.wanted !== undefined) changes.wanted = optionalText(input.wanted, "wanted", 4000);
  if (input.doneMeans !== undefined)
    changes.doneMeans = optionalText(input.doneMeans, "doneMeans", 4000);
  if (input.method !== undefined) changes.method = methodOf(input.method);
  if (input.outcome === undefined && Object.keys(changes).length === 0)
    throw Error("issue.update needs title, wanted, doneMeans, outcome or method");
  return store.tx(() => {
    const issue = findIssue(store, input.issue);
    const outcome = outcomeRef(store, input.outcome);
    if (outcome !== undefined) changes.outcome = outcome?.number ?? null;
    const id = `turnless-item-event:${hash([principal.actor, "update", issue.number, key(input.key)])}`;
    const digest = hash(changes);
    const saved = keyedEvent(store, ITEM_EVENTS, id, digest);
    if (saved?.request_digest) return itemReceipt(store, issue.number, id);
    const parts = [];
    if (changes.title !== undefined) parts.push(`retitled it "${shortLine(changes.title)}"`);
    if (changes.wanted !== undefined)
      parts.push(changes.wanted === null ? "cleared what's wanted" : `wanted: ${shortLine(changes.wanted)}`);
    if (changes.doneMeans !== undefined)
      parts.push(
        changes.doneMeans === null ? "cleared what done means" : `done means: ${shortLine(changes.doneMeans)}`,
      );
    if (outcome !== undefined)
      parts.push(outcome === null ? "took it off its outcome" : `put it under outcome #${outcome.number} ${shortLine(outcome.title)}`);
    if (changes.method !== undefined)
      parts.push(
        changes.method === null ? "cleared the method" : `method ${changes.method.name} ${changes.method.version}`,
      );
    const expected = { kind: "update", body: parts.join("; "), data: JSON.stringify(changes) };
    if (replay(saved, expected, ITEM_EVENTS)) return itemReceipt(store, issue.number, id);
    requireActive(outcome);
    const lead = leadForIssueOwner(store, principal, issue);
    if (
      !(lead && isLead(principal, lead)) &&
      !isRosterAdministrator(principal) &&
      principal.actor !== issue.owner &&
      principal.actor !== issue.opener
    )
      throw Error("Only the lead, an administrator, the owner or the opener can update this issue");
    ensureAuthor(store, principal);
    const set = [];
    const values = [];
    const column = (name, value) => {
      set.push(`${name}=?`);
      values.push(value);
    };
    if (changes.title !== undefined) {
      if (issue.opened_title === null) column("opened_title", issue.title);
      column("title", changes.title);
    }
    if (changes.wanted !== undefined) column("wanted", changes.wanted);
    if (changes.doneMeans !== undefined) column("done_means", changes.doneMeans);
    if (changes.outcome !== undefined) column("outcome", changes.outcome);
    if (changes.method !== undefined) {
      column("method_name", changes.method?.name ?? null);
      column("method_version", changes.method?.version ?? null);
    }
    store.db
      .prepare(`UPDATE turnless_issues SET ${set.join(",")} WHERE number=?`)
      .run(...values, issue.number);
    addItemEvent(store, principal, { id, issue: issue.number, ...expected, digest });
    // What the owner is chasing changed under them: tell them.
    if (
      issue.owner &&
      issue.state === "open" &&
      (changes.wanted !== undefined || changes.doneMeans !== undefined || changes.method !== undefined)
    )
      wake(
        store,
        principal,
        findIssue(store, issue.number),
        id,
        [ownerRecipient(issue)],
        `${actorTitle(store, principal.actor)} updated issue #${issue.number}, which you own: ${expected.body}.\n${ownerText(issue.number)}`,
      );
    return itemReceipt(store, issue.number, id);
  });
}

// ---- Outcomes: what a group of items is for, owned by one seat. ----

function outcomeView(store, outcome) {
  const counts = Object.fromEntries(
    store.db
      .prepare("SELECT state,count(*) AS n FROM turnless_issues WHERE outcome=? GROUP BY state")
      .all(outcome.number)
      .map((r) => [r.state, r.n]),
  );
  return {
    number: outcome.number,
    id: outcome.id,
    title: outcome.title,
    measure: outcome.measure,
    state: outcome.state,
    owner: outcome.owner_seat,
    ownerName: outcome.owner_name,
    createdBy: outcome.created_by,
    createdByName: actorTitle(store, outcome.created_by, { storedName: outcome.created_by_name }),
    createdAt: outcome.created_at,
    updatedAt: outcome.updated_at,
    open: counts.open ?? 0,
    closed: counts.closed ?? 0,
  };
}

const outcomeOwnerText = (o) =>
  `You own outcome #${o.number}: ${o.title}\nMeasure: ${o.measure}\nKeep its items moving: issue.list {outcome: ${o.number}} shows them; open or rank items so the measure moves, and set it achieved or dropped with outcome.update.`;

function wakeOutcomeOwner(store, principal, outcome, eventId) {
  if (!outcome.owner || outcome.owner === principal.actor) return;
  queueMessage(store, {
    id: `${ISSUE_WAKE_PREFIX}${hash([eventId, outcome.owner])}`,
    title: `Outcome #${outcome.number}: ${outcome.title}`.slice(0, 200),
    body: outcomeOwnerText(outcome),
    author: principal.actor,
    recipient: outcome.owner,
    projectId: outcome.owner_project,
    senderProjectId: principal.projectId,
    metadata: { outcome: outcome.number },
  });
}

function outcomeOwner(store, principal, owner) {
  if (owner !== undefined) return messageRecipient(store, principal, owner);
  if (!principal.nativeThreadId) return null;
  try {
    return messageRecipient(store, principal, principal.nativeThreadId);
  } catch {
    return null;
  }
}

function createOutcome(store, principal, input) {
  const title = text(input.title, "outcome title", 200);
  const measure = text(input.measure, "outcome measure", 2000);
  const id = `turnless-outcome:${hash([principal.actor, "create", key(input.key)])}`;
  const digest = hash({ title, measure, owner: input.owner });
  return store.tx(() => {
    const existing = store.db.prepare("SELECT * FROM turnless_outcomes WHERE id=?").get(id);
    if (existing) {
      if (existing.request_digest
        ? existing.request_digest !== digest
        : existing.title !== title || existing.measure !== measure)
        throw Error("Outcome key conflicts with an earlier command; use a new key");
      return outcomeView(store, existing);
    }
    const owner = outcomeOwner(store, principal, input.owner);
    ensureAuthor(store, principal);
    const now = store.now();
    const { lastInsertRowid } = store.db
      .prepare(
        `INSERT INTO turnless_outcomes(id,project_id,title,measure,owner,owner_seat,owner_name,owner_project,state,
          created_by,created_by_name,created_at,updated_at,request_digest) VALUES(?,?,?,?,?,?,?,?,'active',?,?,?,?,?)`,
      )
      .run(
        id,
        principal.projectId,
        title,
        measure,
        owner?.actor ?? null,
        owner?.id ?? null,
        owner?.title ?? null,
        owner?.projectId ?? null,
        principal.actor,
        actorTitle(store, principal.actor),
        now,
        now,
        digest,
      );
    const outcome = findOutcome(store, Number(lastInsertRowid));
    wakeOutcomeOwner(store, principal, outcome, id);
    return outcomeView(store, outcome);
  });
}

function updateOutcome(store, principal, input) {
  const changes = {};
  if (input.title !== undefined) changes.title = text(input.title, "outcome title", 200);
  if (input.measure !== undefined) changes.measure = text(input.measure, "outcome measure", 2000);
  if (input.state !== undefined) {
    if (!["active", "achieved", "dropped"].includes(input.state))
      throw Error("Outcome state must be active, achieved or dropped");
    changes.state = input.state;
  }
  if (input.owner === undefined && Object.keys(changes).length === 0)
    throw Error("outcome.update needs title, measure, owner or state");
  return store.tx(() => {
    const outcome = findOutcome(store, input.outcome);
    const id = `turnless-outcome-event:${hash([principal.actor, "update", outcome.number, key(input.key)])}`;
    const digest = hash({ ...changes, owner: input.owner });
    const saved = keyedEvent(store, ITEM_EVENTS, id, digest);
    if (saved?.request_digest) return outcomeView(store, outcome);
    const owner = input.owner === undefined ? undefined : messageRecipient(store, principal, input.owner);
    if (owner) changes.owner = owner.id;
    const parts = [];
    if (changes.title !== undefined) parts.push(`retitled it "${shortLine(changes.title)}"`);
    if (changes.measure !== undefined) parts.push(`measure: ${shortLine(changes.measure)}`);
    if (owner) parts.push(`owner ${owner.title}`);
    if (changes.state !== undefined) parts.push(`marked it ${changes.state}`);
    const expected = { kind: "update", body: parts.join("; "), data: JSON.stringify(changes) };
    if (replay(saved, expected, ITEM_EVENTS)) return outcomeView(store, outcome);
    const lead = leadOf(store, principal);
    if (
      !isLead(principal, lead) &&
      !isRosterAdministrator(principal) &&
      principal.actor !== outcome.owner &&
      principal.actor !== outcome.created_by
    )
      throw Error("Only the lead, an administrator, the owner or the creator can update this outcome");
    ensureAuthor(store, principal);
    const set = [];
    const values = [];
    const column = (name, value) => {
      set.push(`${name}=?`);
      values.push(value);
    };
    if (changes.title !== undefined) column("title", changes.title);
    if (changes.measure !== undefined) column("measure", changes.measure);
    if (changes.state !== undefined) column("state", changes.state);
    if (owner) {
      column("owner", owner.actor);
      column("owner_seat", owner.id);
      column("owner_name", owner.title);
      column("owner_project", owner.projectId);
    }
    store.db
      .prepare(`UPDATE turnless_outcomes SET ${set.join(",")} WHERE number=?`)
      .run(...values, outcome.number);
    addItemEvent(store, principal, { id, outcome: outcome.number, ...expected, digest });
    const updated = findOutcome(store, outcome.number);
    if (owner && owner.actor !== outcome.owner) wakeOutcomeOwner(store, principal, updated, id);
    return outcomeView(store, updated);
  });
}

export function listOutcomes(store, _principal, input = {}) {
  const state = input.state ?? "active";
  if (!["active", "achieved", "dropped", "all"].includes(state))
    throw Error("Outcome state must be active, achieved, dropped or all");
  if (!tableExists(store, "turnless_outcomes")) return { outcomes: [] };
  return {
    outcomes: store.db
      .prepare(
        `SELECT * FROM turnless_outcomes WHERE ?='all' OR state=?
        ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, number`,
      )
      .all(state, state)
      .map((o) => outcomeView(store, o)),
  };
}

function readOutcome(store, principal, ref) {
  const outcome = findOutcome(store, ref);
  const items = store.db
    .prepare(
      `SELECT * FROM turnless_issues WHERE outcome=?
      ORDER BY CASE WHEN state='open' THEN 0 ELSE 1 END, rank IS NULL, rank, number`,
    )
    .all(outcome.number);
  const workCounts = itemWorkCounts(store, items.map((issue) => issue.number));
  const workflows = workflowViews(store.db, items.map((item) => item.number));
  return {
    ...outcomeView(store, outcome),
    items: items.map((issue) =>
      row(store, issue, workCounts.get(issue.number), workflows.get(issue.number)),
    ),
    events: store.db
      .prepare("SELECT * FROM turnless_item_events WHERE outcome=? ORDER BY sequence")
      .all(outcome.number)
      .map((e) => ({
        id: e.id,
        kind: e.kind,
        actor: e.actor,
        actorName: actorTitle(store, e.actor, { storedName: e.actor_name }),
        body: e.body,
        createdAt: e.created_at,
      })),
  };
}

// ---- Work links: tasks, To-dos and agent runs carried under an item. ----

/**
 * Which item new work belongs to: an explicit `issue`, else the item of the
 * parent task, else the item of the task the caller is working this turn.
 * Returns null when there is none. An explicit closed item is refused.
 */
export function resolveWorkItem(store, principal, input = {}, repairRun = false, followUpFrom) {
  const item = findWorkItem(store, principal, input);
  if (!item) return null;
  const repairFrom = followUpFrom
    ? workflowRunRepairFrom(store.db, item.issue, principal.actor, followUpFrom)
    : repairRun
      ? workflowRepairTask(store.db, item.issue, principal.actor, principal.nativeTurnId)
      : null;
  const hold = workflowHold(store.db, item.issue, principal.actor, repairFrom ?? undefined);
  if (hold) throw Error(hold.message);
  return repairFrom ? { ...item, repairFrom } : item;
}

function findWorkItem(store, principal, { issue, parentId } = {}) {
  if (issue !== undefined && issue !== null) {
    installIssueSchema(store);
    const item = findIssue(store, issue);
    if (item.state === "closed")
      throw Error(`Issue #${item.number} is closed; reopen it before adding work to it`);
    return { issue: item.number, via: "explicit" };
  }
  if (!tableExists(store, "turnless_issue_work")) return null;
  const linked = (ref) =>
    store.db.prepare("SELECT issue FROM turnless_issue_work WHERE kind='task' AND ref=?").get(ref)
      ?.issue;
  const fromParent = parentId ? linked(parentId) : undefined;
  if (fromParent) return { issue: fromParent, via: "inherited" };
  if (!principal.nativeTurnId || !tableExists(store, "turnless_tasks")) return null;
  const current = store.db
    .prepare(
      `SELECT DISTINCT w.issue FROM turnless_tasks t
      JOIN turnless_issue_work w ON w.kind='task' AND w.ref=t.id
      WHERE t.owner=? AND t.turn_id=? AND t.state='working'`,
    )
    .all(principal.actor, principal.nativeTurnId);
  return current.length === 1 ? { issue: current[0].issue, via: "inherited" } : null;
}

/** Records that `ref` (a task id, To-do id or run id) is work under the item. */
export function linkWork(store, principal, item, kind, ref) {
  if (!item) return false;
  installIssueSchema(store);
  const { changes } = store.db
    .prepare("INSERT OR IGNORE INTO turnless_issue_work VALUES(?,?,?,?,?,?)")
    .run(item.issue, kind, ref, principal.actor, item.via, store.now());
  if (changes) {
    if (kind === "run" && item.repairFrom)
      recordStep(
        store,
        item.issue,
        principal.actor,
        "step.workAuthorized",
        "Authorized a run for the current repair",
        { repairFrom: item.repairFrom },
        ref,
      );
    else
      store.db
        .prepare("UPDATE turnless_issues SET updated_at=? WHERE number=?")
        .run(store.now(), item.issue);
  }
  return changes > 0;
}

function commentIssue(store, principal, input) {
  const body = text(input.body, "comment", 16000);
  if (input.askOpener !== undefined && typeof input.askOpener !== "boolean")
    throw Error("issue.comment askOpener must be true or false");
  if (input.needsAnswerNow !== undefined && typeof input.needsAnswerNow !== "boolean")
    throw Error("issue.comment needsAnswerNow must be true or false");
  const askOpener = input.askOpener === true;
  const needsAnswerNow = input.needsAnswerNow === true;
  return store.tx(() => {
    const issue = findIssue(store, input.issue);
    const id = `turnless-issue-event:${hash([principal.actor, "comment", issue.number, key(input.key)])}`;
    const expected = { kind: "comment", body, data: JSON.stringify({
      ...(askOpener ? { askOpener } : {}),
      ...(needsAnswerNow ? { needsAnswerNow } : {}),
    }) };
    if (replay(keyedEvent(store, ISSUE_EVENTS, id), expected, ISSUE_EVENTS))
      return issueReceipt(store, issue.number, id);
    // The owner hears other people's comments. An owner's question reaches the
    // opener. The lead still hears about issues without an active owner.
    const recipients = issue.owner
      ? reach(
          store,
          principal,
          issue,
          [
            ownerRecipient(issue),
            ...(askOpener && principal.actor === issue.owner ? [openerRecipient(issue)] : []),
          ],
          { ownerOnly: true },
        ).recipients
      : [leadOf(store, principal)];
    ensureAuthor(store, principal);
    addEvent(store, principal, issue.number, { id, ...expected });
    wake(store, principal, issue, id, recipients, body, {
      comment: true, hold: !needsAnswerNow, urgent: needsAnswerNow,
    });
    return issueReceipt(store, issue.number, id);
  });
}

function assignIssue(store, principal, input) {
  if (input.owner === undefined && input.rank === undefined)
    throw Error("issue.assign needs an owner, a rank or both");
  if (
    input.rank !== undefined &&
    input.rank !== null &&
    (!Number.isSafeInteger(input.rank) || input.rank < 1)
  )
    throw Error("Issue rank must be a whole number from 1 (first), or null to clear it");
  return store.tx(() => {
    const issue = findIssue(store, input.issue);
    const id = `turnless-issue-event:${hash([principal.actor, "assign", issue.number, key(input.key)])}`;
    const digest = hash({ owner: input.owner, rank: input.rank });
    const saved = keyedEvent(store, ISSUE_EVENTS, id, digest);
    if (saved?.request_digest) return issueReceipt(store, issue.number, id);
    const lead = leadOf(store, principal);
    if (!isLead(principal, lead) && !isRosterAdministrator(principal))
      throw Error(
        "Only the issue lead or a roster administrator can assign or rank issues; comment to ask the lead",
      );
    const owner =
      input.owner === undefined ? undefined : messageRecipient(store, principal, input.owner);
    if (owner && owner.actor === principal.actor)
      throw Error("Self-assign refused: the lead assigns issues to someone else");
    const data = JSON.stringify({
      ...(owner ? { owner: owner.id } : {}),
      ...(input.rank !== undefined ? { rank: input.rank } : {}),
    });
    const parts = [];
    if (owner) parts.push(`assigned ${owner.title}`);
    if (input.rank !== undefined)
      parts.push(input.rank === null ? "cleared the rank" : `ranked ${input.rank}`);
    const expected = { kind: "assign", body: parts.join(" and "), data };
    if (replay(saved, expected, ISSUE_EVENTS))
      return issueReceipt(store, issue.number, id);
    if (issue.state === "closed") throw Error(`Issue #${issue.number} is closed; reopen it first`);
    ensureAuthor(store, principal);
    if (owner)
      store.db
        .prepare(
          "UPDATE turnless_issues SET owner=?,owner_seat=?,owner_name=?,owner_project=? WHERE number=?",
        )
        .run(owner.actor, owner.id, owner.title, owner.projectId, issue.number);
    if (input.rank !== undefined)
      store.db
        .prepare("UPDATE turnless_issues SET rank=? WHERE number=?")
        .run(input.rank, issue.number);
    addEvent(store, principal, issue.number, { id, ...expected, digest });
    if (owner && owner.actor !== issue.owner) {
      const leadAssigns = isLead(principal, lead);
      const toOpener = leadAssigns && owner.actor === issue.opener;
      wake(
        store, principal, findIssue(store, issue.number), id, [owner],
        toOpener ? "you opened this; it is now yours" : ownerText(issue.number),
        { short: toOpener, hold: leadAssigns },
      );
    }
    return issueReceipt(store, issue.number, id);
  });
}

function closeIssue(store, principal, input) {
  const body = text(input.body, "closing comment", 16000);
  return store.tx(() => {
    const issue = findIssue(store, input.issue);
    const kept = input.duplicateOf === undefined ? null : findIssue(store, input.duplicateOf);
    if (kept && kept.number === issue.number) throw Error("An issue cannot duplicate itself");
    const id = `turnless-issue-event:${hash([principal.actor, "close", issue.number, key(input.key)])}`;
    const expected = {
      kind: "close",
      body,
      data: JSON.stringify(kept ? { duplicateOf: kept.number } : {}),
    };
    if (replay(keyedEvent(store, ISSUE_EVENTS, id), expected, ISSUE_EVENTS))
      return issueReceipt(store, issue.number, id);
    const lead = leadForIssueOwner(store, principal, issue);
    if (
      !(lead && isLead(principal, lead)) &&
      !isRosterAdministrator(principal) &&
      principal.actor !== issue.owner &&
      principal.actor !== issue.opener
    )
      throw Error("Only the lead, an administrator, the owner or the opener can close this issue");
    if (issue.state === "closed") throw Error(`Issue #${issue.number} is already closed`);
    const workflow = workflowState(store.db, issue.number);
    if (workflow && workflow.phase !== "complete")
      throw Error(`Issue #${issue.number} cannot close before its workflow finishes`);
    ensureAuthor(store, principal);
    store.db
      .prepare(
        "UPDATE turnless_issues SET state='closed',closed_at=?,closed_by=?,duplicate_of=? WHERE number=?",
      )
      .run(store.now(), principal.actor, kept?.number ?? null, issue.number);
    addEvent(store, principal, issue.number, { id, ...expected });
    if (kept)
      addEvent(store, principal, kept.number, {
        id: `${id}:kept`,
        kind: "duplicate",
        body: `#${issue.number} was closed as a duplicate of this issue`,
        data: JSON.stringify({ duplicate: issue.number }),
      });
    const name = actorTitle(store, principal.actor);
    // The owner and the opener hear of a close, minus whoever closed it. An
    // unowned issue also tells the lead; an owned one only when archived
    // characters leave nobody else to hear.
    const { recipients, fellBack } = issue.owner
      ? reach(store, principal, issue, [ownerRecipient(issue), openerRecipient(issue)], { lead })
      : { recipients: [openerRecipient(issue), lead], fellBack: false };
    wake(
      store,
      principal,
      findIssue(store, issue.number),
      id,
      recipients,
      `${fellBack ? archivedNote(issue.number) : ""}${name} closed issue #${issue.number}${kept ? ` as a duplicate of #${kept.number}` : ""}. Reopen it with issue.reopen if it isn't fixed.`,
    );
    return issueReceipt(store, issue.number, id);
  });
}

function reopenIssue(store, principal, input) {
  const body = text(input.body, "reopen comment", 16000);
  return store.tx(() => {
    const issue = findIssue(store, input.issue);
    const id = `turnless-issue-event:${hash([principal.actor, "reopen", issue.number, key(input.key)])}`;
    const expected = { kind: "reopen", body, data: "{}" };
    if (replay(keyedEvent(store, ISSUE_EVENTS, id), expected, ISSUE_EVENTS))
      return issueReceipt(store, issue.number, id);
    if (issue.state === "open") throw Error(`Issue #${issue.number} is already open`);
    const lead = leadForIssueOwner(store, principal, issue);
    ensureAuthor(store, principal);
    store.db
      .prepare(
        "UPDATE turnless_issues SET state='open',closed_at=NULL,closed_by=NULL,duplicate_of=NULL WHERE number=?",
      )
      .run(issue.number);
    addEvent(store, principal, issue.number, { id, ...expected });
    const name = actorTitle(store, principal.actor);
    const reopened = findIssue(store, issue.number);
    if (issue.owner) {
      const { recipients, fellBack } = reach(store, principal, issue, [ownerRecipient(issue)], { lead });
      wake(
        store,
        principal,
        reopened,
        id,
        recipients,
        fellBack
          ? `${archivedNote(issue.number)}${name} reopened issue #${issue.number}.`
          : `${name} reopened issue #${issue.number}, which you own.\n${ownerText(issue.number)}`,
      );
    } else
      wake(
        store,
        principal,
        reopened,
        id,
        [lead],
        `${name} reopened issue #${issue.number}. ${leadOpenText(issue.number)}`,
      );
    return issueReceipt(store, issue.number, id);
  });
}

const methodView = (issue) =>
  issue.method_name ? { name: issue.method_name, version: issue.method_version ?? "" } : null;

// new: nobody owns it yet; assigned: owned, nothing running; working: linked
// work is open; waiting: a linked To-do waits on the user; closed.
function stageOf(issue, { waitingTodo, openWork }) {
  if (issue.state === "closed") return "closed";
  if (waitingTodo) return "waiting";
  if (openWork) return "working";
  return issue.owner ? "assigned" : "new";
}

// Older Boards (and the read-only human views) may lack the item columns; a
// missing column reads as empty.
function row(store, issue, counts = { openWork: 0, waitingTodo: false }, workflow) {
  return {
    number: issue.number,
    id: issue.id,
    title: issue.title,
    state: issue.state,
    owner: issue.owner_seat,
    ownerName: issue.owner_name,
    opener: issue.opener,
    openerName: actorTitle(store, issue.opener, { storedName: issue.opener_name }),
    rank: issue.rank,
    duplicateOf: issue.duplicate_of,
    openedAt: issue.opened_at,
    updatedAt: issue.updated_at,
    closedAt: issue.closed_at,
    comments: store.db
      .prepare("SELECT count(*) AS n FROM turnless_issue_events WHERE issue=? AND kind='comment'")
      .get(issue.number).n,
    outcome: issue.outcome ?? null,
    method: methodView(issue),
    stage: stageOf(issue, counts),
    openWork: counts.openWork,
    ...workflow,
  };
}

export function listIssues(store, principal, input = {}) {
  const state = input.state ?? "open";
  if (!["open", "closed", "all"].includes(state))
    throw Error("Issue state must be open, closed or all");
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw Error("Limit must be 1–200");
  if (input.search !== undefined && typeof input.search !== "string")
    throw Error("Search must be text");
  const owner =
    input.owner === undefined ? undefined : messageRecipient(store, principal, input.owner).actor;
  // outcome: an outcome's items, or "none" for items under no outcome.
  const outcome =
    input.outcome === undefined
      ? undefined
      : input.outcome === "none" || input.outcome === null
        ? null
        : findOutcome(store, input.outcome).number;
  const rows = store.db
    .prepare(
      `SELECT * FROM turnless_issues
      WHERE (?='all' OR state=?)
        AND (? IS NULL OR owner=?)
        AND (?='' OR instr(lower(title || char(10) || body),lower(?))>0
          OR ('#' || number)=? OR CAST(number AS TEXT)=?)
        ${outcome === undefined ? "" : outcome === null ? "AND outcome IS NULL" : "AND outcome=?"}
      ORDER BY CASE WHEN state='open' THEN 0 ELSE 1 END,
        CASE WHEN state='open' THEN rank IS NULL END, CASE WHEN state='open' THEN rank END,
        CASE WHEN state='open' THEN updated_at ELSE closed_at END DESC, number DESC
      LIMIT ?`,
    )
    .all(
      state,
      state,
      owner ?? null,
      owner ?? null,
      input.search?.trim() ?? "",
      input.search?.trim() ?? "",
      input.search?.trim() ?? "",
      input.search?.trim() ?? "",
      ...(typeof outcome === "number" ? [outcome] : []),
      limit,
    );
  const counts = Object.fromEntries(
    store.db
      .prepare("SELECT state,count(*) AS n FROM turnless_issues GROUP BY state")
      .all()
      .map((r) => [r.state, r.n]),
  );
  const numbers = rows.map((issue) => issue.number);
  const workCounts = itemWorkCounts(store, numbers);
  const workflows = workflowViews(store.db, numbers);
  const issues = rows.map((issue) =>
    row(store, issue, workCounts.get(issue.number), workflows.get(issue.number)),
  );
  // The outcomes these items serve, plus every active one, for grouping.
  const used = new Set(issues.map((i) => i.outcome).filter((n) => n !== null));
  const outcomes = listOutcomes(store, principal, { state: "all" }).outcomes.filter(
    (o) => o.state === "active" || used.has(o.number),
  );
  return {
    issues,
    open: counts.open ?? 0,
    closed: counts.closed ?? 0,
    outcomes,
  };
}

// What issue.comment, issue.assign, issue.close and issue.reopen answer: the
// issue's current state and the event just recorded, never the body or the
// comment list (issue.read has those). Long issues would otherwise put every
// comment into the caller's context on every change.
function issueReceipt(store, number, eventId) {
  const issue = findIssue(store, number);
  return {
    number: issue.number,
    id: issue.id,
    title: issue.title,
    state: issue.state,
    owner: issue.owner_seat,
    ownerName: issue.owner_name,
    rank: issue.rank,
    duplicateOf: issue.duplicate_of,
    updatedAt: issue.updated_at,
    event: eventId,
  };
}

// The item fields a mutation answers alongside the short receipt.
function itemReceipt(store, number, eventId) {
  const issue = findIssue(store, number);
  return {
    ...issueReceipt(store, number, eventId),
    wanted: issue.wanted ?? null,
    doneMeans: issue.done_means ?? null,
    outcome: issue.outcome ?? null,
    method: methodView(issue),
  };
}

export function readIssue(store, _principal, issueRef) {
  const issue = findIssue(store, issueRef);
  const work = itemWork(store, issue.number);
  const issueEvents = events(store, issue.number);
  const itemEvents = tableExists(store, "turnless_item_events")
    ? store.db
        .prepare("SELECT * FROM turnless_item_events WHERE issue=? ORDER BY sequence")
        .all(issue.number)
    : [];
  const outcome =
    issue.outcome != null && tableExists(store, "turnless_outcomes")
      ? store.db.prepare("SELECT * FROM turnless_outcomes WHERE number=?").get(issue.outcome)
      : undefined;
  const lastClose = issueEvents.findLast((e) => e.kind === "close");
  const receipts = itemReceipts(store, issue.number);
  return {
    ...row(
      store,
      issue,
      {
        waitingTodo: work.some((w) => w.kind === "todo" && w.state === "waiting"),
        openWork: work.filter(workOpen).length,
      },
      workflowViews(store.db, [issue.number]).get(issue.number),
    ),
    body: issue.body,
    ...(receipts.length > 0 ? { receipts } : {}),
    closedBy: issue.closed_by,
    duplicates: store.db
      .prepare("SELECT number FROM turnless_issues WHERE duplicate_of=? ORDER BY number")
      .all(issue.number)
      .map((r) => r.number),
    events: issueEvents.map((e) => ({
      id: e.id,
      kind: e.kind,
      actor: e.actor,
      actorName: e.actor_name,
      body: e.body,
      createdAt: e.created_at,
      ...e.data,
    })),
    wanted: issue.wanted ?? null,
    doneMeans: issue.done_means ?? null,
    outcomeTitle: outcome?.title ?? null,
    proof: issue.state === "closed" && lastClose ? lastClose.body : null,
    work,
    timeline: itemTimeline(store, issue, issueEvents, itemEvents, work),
  };
}

const commands = {
  "issue.open": openIssue,
  "issue.comment": commentIssue,
  "issue.assign": assignIssue,
  "issue.close": closeIssue,
  "issue.reopen": reopenIssue,
  "issue.list": listIssues,
  "issue.read": (store, principal, input) => readIssue(store, principal, input.issue),
  "issue.update": updateIssue,
  "outcome.create": createOutcome,
  "outcome.update": updateOutcome,
  "outcome.list": listOutcomes,
  "outcome.get": (store, principal, input) => readOutcome(store, principal, input.outcome),
};

/** Runs issue.* and outcome.* commands. */
export function executeIssueCommand(store, principal, input) {
  installIssueSchema(store);
  return commands[input.command](store, principal, input);
}
