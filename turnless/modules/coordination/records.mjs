// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Memory from what Turnless already records: decisions, plus each agent's own
// Board record (tasks with results and answers, messages to and from it).
// Everything is a query; nothing is summarised and nothing leaves the Board.
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { ANNOUNCEMENT_COPY_PREFIX } from "./announcements.mjs";
import { readPrivateFile } from "./notes.mjs";
import { isRosterAdministrator, isRosterOwner } from "./roster.mjs";

const DECISION_TEXT = 300;
/** A rule is a paragraph of the company basics, so it may run longer than a decision. */
const RULE_TEXT = 1000;
const RULE_HEADING = 80;
const AUTO_TEXT = 1000;
const CUT = 4096;

const isHumanDecision = (decidedBy) => decidedBy === "user";

export function installDecisionSchema(store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS turnless_decisions (
      id TEXT PRIMARY KEY, text TEXT NOT NULL, decided_by TEXT NOT NULL, via TEXT,
      decided_at TEXT NOT NULL, scope TEXT NOT NULL, source TEXT, replaces TEXT,
      recorded_by TEXT NOT NULL, key TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE(recorded_by, key));
    CREATE INDEX IF NOT EXISTS turnless_decisions_replaces ON turnless_decisions(replaces);`);
  if (
    !store.db
      .prepare("PRAGMA table_info(turnless_decisions)")
      .all()
      .some((column) => column.name === "question")
  )
    store.db.exec("ALTER TABLE turnless_decisions ADD COLUMN question TEXT");
  const columns = store.db
    .prepare("PRAGMA table_info(turnless_decisions)")
    .all()
    .map((column) => column.name);
  // A rule is a decision that is part of the company basics, under a heading.
  if (!columns.includes("heading"))
    store.db.exec("ALTER TABLE turnless_decisions ADD COLUMN heading TEXT");
}

const oneLine = (value) => String(value).replace(/\s+/g, " ").trim();
const cut = (value, limit) => (value.length > limit ? `${value.slice(0, limit - 1)}…` : value);
/** Up to ~160 characters around the first match, or the start of the first text. */
function snippetOf(texts, needle) {
  const all = texts.filter((t) => typeof t === "string" && t.trim()).map(oneLine);
  if (!all.length) return "";
  const hit = needle ? all.find((t) => t.toLowerCase().includes(needle)) : undefined;
  const text = hit ?? all[0];
  if (!hit) return cut(text, 160);
  const at = text.toLowerCase().indexOf(needle);
  const start = Math.max(0, at - 60);
  const piece = text.slice(start, start + 160);
  return `${start > 0 ? "…" : ""}${piece}${start + 160 < text.length ? "…" : ""}`;
}
const title = (store, id) =>
  store.db.prepare("SELECT title FROM recipients WHERE id=?").get(id)?.title ?? id;

function nextDecisionId(store) {
  const row = store.db
    .prepare(
      "SELECT max(CAST(substr(id,3) AS INTEGER)) AS n FROM turnless_decisions WHERE id LIKE 'd-%'",
    )
    .get();
  return `d-${(row?.n ?? 0) + 1}`;
}

function isoDate(value, name) {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value)))
    throw Error(`${name} must be an ISO date-time`);
  return new Date(Date.parse(value)).toISOString();
}

function insertDecision(store, row) {
  const existing = store.db
    .prepare("SELECT * FROM turnless_decisions WHERE recorded_by=? AND key=?")
    .get(row.recorded_by, row.key);
  if (existing) {
    if (
      existing.text !== row.text ||
      existing.replaces !== row.replaces ||
      (existing.heading ?? null) !== (row.heading ?? null)
    )
      throw Error("Stable key conflicts with an earlier decision");
    return existing.id;
  }
  const id = nextDecisionId(store);
  store.db
    .prepare(
      `INSERT INTO turnless_decisions
      (id,text,decided_by,via,decided_at,scope,source,replaces,recorded_by,key,created_at,question,heading)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      row.text,
      row.decided_by,
      row.via ?? null,
      row.decided_at,
      row.scope,
      row.source ?? null,
      row.replaces ?? null,
      row.recorded_by,
      row.key,
      store.now(),
      row.question ?? null,
      row.heading ?? null,
    );
  return id;
}

// For people's screens, which say "You" rather than any name.
const humanDecisionView = (store, row) => ({
  ...decisionView(store, row),
  byHuman: isHumanDecision(row.decided_by),
  ...(isHumanDecision(row.decided_by) && row.via ? { viaName: title(store, row.via) } : {}),
});

export function ownerDisplayName(store) {
  try {
    const profile = JSON.parse(
      readPrivateFile(join(dirname(dirname(store.path)), "first-team.json"), "First-run profile"),
    );
    const name = profile?.input?.displayName;
    if (typeof name === "string" && name.trim()) return oneLine(name).slice(0, 100);
  } catch {
    /* Optional profile metadata must never stop Board reads. */
  }
  return "the user";
}

function decisionView(store, row) {
  const supersededBy = store.db
    .prepare("SELECT id FROM turnless_decisions WHERE replaces=? ORDER BY created_at LIMIT 1")
    .get(row.id)?.id;
  const decidedBy = isHumanDecision(row.decided_by)
    ? row.via
      ? `${title(store, row.via)} for ${ownerDisplayName(store)}`
      : ownerDisplayName(store)
    : title(store, row.decided_by);
  return {
    id: row.id,
    text: row.text,
    decidedBy,
    decidedAt: row.decided_at,
    scope: row.scope,
    source: row.source,
    ...(row.question ? { question: row.question } : {}),
    ...(row.heading ? { rule: true, heading: row.heading } : {}),
    ...(row.replaces ? { replaces: row.replaces } : {}),
    ...(supersededBy ? { supersededBy } : {}),
  };
}

/**
 * Current decisions (not rules, not replaced) for the company and `projectId`
 * decided at or after `since`, oldest first, as a new or returning seat reads them.
 */
export function decisionsSince(store, projectId, since) {
  const columns = store.db.prepare("PRAGMA table_info(turnless_decisions)").all();
  if (!columns.length) return [];
  const plain = columns.some((column) => column.name === "heading") ? "AND d.heading IS NULL" : "";
  return store.db
    .prepare(
      `SELECT * FROM turnless_decisions d
      WHERE NOT EXISTS (SELECT 1 FROM turnless_decisions n WHERE n.replaces=d.id)
        AND (d.scope='company' OR d.scope=?) ${plain} AND d.decided_at>=?
      ORDER BY d.decided_at, d.rowid`,
    )
    .all(projectId ?? "", since)
    .map((row) => decisionView(store, row));
}

/**
 * Administrators and owners record decisions attributed to the recording agent, within their
 * authority. Decisions are never edited; a new one replaces an old one.
 */
export function recordDecision(store, principal, input) {
  if (!isRosterAdministrator(principal) && !isRosterOwner(store, principal))
    throw Error("Only administrators and owners can record decisions");
  if (typeof input.key !== "string" || !input.key.trim())
    throw Error("Decision refused: key is required");
  const rule = input.rule === true;
  if (input.rule !== undefined && typeof input.rule !== "boolean")
    throw Error("Decision refused: rule must be true or false");
  if (rule && !isRosterAdministrator(principal))
    throw Error("Only company administrators can record rules; they are the company basics");
  const heading = rule ? oneLine(input.heading ?? "") : "";
  if (rule && (!heading || heading.length > RULE_HEADING))
    throw Error(`Rule refused: heading is required, at most ${RULE_HEADING} characters`);
  if (!rule && input.heading !== undefined)
    throw Error("Decision refused: heading is only for rules (rule:true)");
  if (rule && input.scope !== undefined && input.scope !== "company")
    throw Error("Rule refused: rules are company-wide");
  // Rules keep their line breaks (they read as basics); decisions are one line.
  const text = rule ? String(input.text ?? "").trim() : oneLine(input.text ?? "");
  if (!text) throw Error("Decision refused: text is required");
  if (!rule && text.length > DECISION_TEXT)
    throw Error(`Decision refused: one line of at most ${DECISION_TEXT} characters`);
  if (rule && text.length > RULE_TEXT) throw Error(`Rule refused: at most ${RULE_TEXT} characters`);
  // Left out, the decision is the calling seat's own.
  const decidedBy = input.decidedBy ?? "self";
  if (!["user", "self"].includes(decidedBy)) throw Error("decidedBy must be user or self");
  // The server passes the Board's projects as a Set.
  const projects = new Set(principal.attachedProjectIds ?? [principal.projectId]);
  const scope =
    input.scope === undefined || input.scope === "company"
      ? "company"
      : input.scope === "project"
        ? (principal.sourceProjectId ?? principal.projectId)
        : input.scope;
  if (scope !== "company" && !projects.has(scope))
    throw Error("scope must be company, project, or a project ID on this Board");
  const source = input.source === undefined ? null : cut(oneLine(input.source), 300);
  return store.tx(() => {
    installDecisionSchema(store);
    if (input.replaces !== undefined) {
      const old = store.db
        .prepare("SELECT id FROM turnless_decisions WHERE id=?")
        .get(input.replaces);
      if (!old) throw Error(`No decision ${input.replaces}`);
      const newer = store.db
        .prepare("SELECT id, recorded_by, key FROM turnless_decisions WHERE replaces=?")
        .get(input.replaces);
      if (newer && !(newer.recorded_by === principal.nativeThreadId && newer.key === input.key))
        throw Error(`${input.replaces} was already replaced by ${newer.id}`);
    }
    const id = insertDecision(store, {
      text,
      decided_by: decidedBy !== "self" ? "user" : principal.actor,
      decided_at:
        input.decidedAt === undefined ? store.now() : isoDate(input.decidedAt, "decidedAt"),
      scope,
      source,
      replaces: input.replaces ?? null,
      recorded_by: principal.nativeThreadId,
      key: input.key,
      heading: rule ? heading : null,
    });
    return decisionView(
      store,
      store.db.prepare("SELECT * FROM turnless_decisions WHERE id=?").get(id),
    );
  });
}

/**
 * The rules in force, grouped by heading. A rule keeps the place of the first rule
 * it (eventually) replaced, so rewording one doesn't move it; a heading sits where
 * its earliest rule does. A replaced rule drops out, and so does one replaced by a
 * plain decision.
 */
export function companyRules(store) {
  // Reads only (seat briefs open the Board read-only): no table or column yet, no rules.
  const columns = store.db.prepare("PRAGMA table_info(turnless_decisions)").all();
  if (!columns.some((column) => column.name === "heading")) return [];
  const rows = store.db
    .prepare(
      "SELECT id, text, heading, replaces, created_at FROM turnless_decisions ORDER BY created_at, rowid",
    )
    .all();
  const byId = new Map(rows.map((row, index) => [row.id, { ...row, index }]));
  const replaced = new Set(rows.map((row) => row.replaces).filter(Boolean));
  const place = (row) => {
    let first = row;
    for (
      const seen = new Set();
      first.replaces && byId.has(first.replaces) && !seen.has(first.id);
    ) {
      seen.add(first.id);
      first = byId.get(first.replaces);
    }
    return first.index;
  };
  const rules = rows
    .filter((row) => row.heading && !replaced.has(row.id))
    .map((row) => ({
      id: row.id,
      heading: row.heading,
      text: row.text,
      place: place(byId.get(row.id)),
    }))
    .sort((a, b) => a.place - b.place);
  const groups = new Map();
  for (const rule of rules) {
    if (!groups.has(rule.heading)) groups.set(rule.heading, []);
    groups.get(rule.heading).push({ id: rule.id, text: rule.text });
  }
  return [...groups].map(([heading, items]) => ({ heading, rules: items }));
}

/** The company basics as seats read them: the short intro, then each heading's rules. */
export function companyBasicsText(intro, groups) {
  // One-line "- " rules in a row stay one list; anything else is its own paragraph.
  const bullet = (text) => text.startsWith("- ") && !text.includes("\n");
  const join = (rules) =>
    rules
      .map((rule, i) =>
        i === 0
          ? rule.text
          : `${bullet(rule.text) && bullet(rules[i - 1].text) ? "\n" : "\n\n"}${rule.text}`,
      )
      .join("");
  const body = groups.map(({ heading, rules }) => `## ${heading}\n\n${join(rules)}`).join("\n\n");
  return [intro.trim(), body].filter(Boolean).join("\n\n");
}

/**
 * the user's answer to a decision To-do (or a plain question) is a decision, linked to
 * its task. Runs inside the answering transaction. Action To-dos ("Done") are not.
 */
export function decisionFromAnswer(store, task, answer, delegate) {
  const question = task.question;
  if (question?.answerer !== "human" || question.kind === "action") return;
  // The welcome's "What should we do first?" picks a task, not a team rule.
  if (task.id === "turnless-first-next") return;
  // This is the first-run recommendation button's exact answer. Free text stays verbatim.
  const selected =
    question.recommendation && answer === `Start this: ${question.recommendation}`
      ? question.recommendation.replace(/^\s*\d+[.)]\s+/, "")
      : answer.startsWith("Approved as recommended: ")
        ? answer.slice("Approved as recommended: ".length)
        : answer;
  installDecisionSchema(store);
  insertDecision(store, {
    // Keep both the chosen rule and the question that gives it meaning.
    text: cut(oneLine(selected), AUTO_TEXT),
    question: question.text,
    decided_by: delegate ?? "user",
    via: null,
    decided_at: store.now(),
    scope: task.projectId,
    source: task.id,
    replaces: null,
    recorded_by: "turnless",
    key: question.id,
  });
}

// Trusted human meeting action: keep the line verbatim and record its author
// as context. Called inside the meeting's transaction, never via seat commands.
export function decisionFromMeetingLine(store, { meeting, line, author, text, projectId }) {
  installDecisionSchema(store);
  return insertDecision(store, {
    text,
    question: `Meeting line by ${author}`,
    decided_by: "user",
    via: null,
    decided_at: store.now(),
    scope: projectId,
    source: `${meeting}:${line}`,
    replaces: null,
    recorded_by: "turnless-meeting",
    key: line,
  });
}

/** Current decisions (or all, with includeSuperseded), newest first. Everyone can read. */
export function listDecisions(store, principal, input = {}) {
  installDecisionSchema(store);
  const limit = input.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error("Limit must be 1–100");
  const scope =
    input.scope === "project" ? (principal.sourceProjectId ?? principal.projectId) : input.scope;
  return store.db
    .prepare(
      `SELECT * FROM turnless_decisions d
      WHERE (?=1 OR NOT EXISTS (SELECT 1 FROM turnless_decisions n WHERE n.replaces=d.id))
        AND (? IS NULL OR d.scope=?)
        AND (? IS NULL OR d.decided_at>=?)
        AND (?='' OR instr(lower(d.text || ' ' || coalesce(d.question,'') || ' ' || coalesce(d.source,'')), lower(?))>0)
      ORDER BY d.decided_at DESC, d.rowid DESC LIMIT ?`,
    )
    .all(
      input.includeSuperseded === true ? 1 : 0,
      scope ?? null,
      scope ?? null,
      input.since ?? null,
      input.since === undefined ? null : isoDate(input.since, "since"),
      input.query ?? "",
      input.query ?? "",
      limit,
    )
    .map((row) => decisionView(store, row));
}

const me = (principal) => [...new Set([principal.actor, principal.nativeThreadId].filter(Boolean))];

/**
 * The caller's own Board record, verbatim, newest first: tasks it owns or assigned
 * (with question, answers and result), messages to and from it, and decisions.
 */
export function searchRecord(store, principal, input = {}) {
  installDecisionSchema(store);
  const limit = input.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw Error("Limit must be 1–20");
  const since = input.since === undefined ? "" : isoDate(input.since, "since");
  const until = input.until === undefined ? "9999" : isoDate(input.until, "until");
  const query = input.query ?? "";
  const ids = me(principal);
  const mine = ids.map(() => "?").join(",");
  const tasks = store.db
    .prepare(
      `SELECT t.id, m.title, r.body, t.state, t.question, t.result, t.owner, m.author,
        m.created_at AS created, t.updated_at AS date,
        (SELECT group_concat(CASE
          WHEN json_extract(h.payload,'$.answeredBy.title') IS NOT NULL
            THEN 'Answer from ' || json_extract(h.payload,'$.answeredBy.title') || ': ' || json_extract(h.payload,'$.answer')
          ELSE json_extract(h.payload,'$.answer') END, char(10)) FROM history h
          WHERE h.message_id=t.id AND h.kind='task-answer') AS answers
      FROM turnless_tasks t JOIN messages m ON m.id=t.id
      JOIN revisions r ON r.message_id=m.id AND r.revision=m.revision
      WHERE (t.owner IN (${mine}) OR m.author IN (${mine}))
        AND t.updated_at>=? AND m.created_at<=?`,
    )
    .all(...ids, ...ids, since, until)
    .map((row) => {
      const question = row.question ? JSON.parse(row.question).text : null;
      const text = [
        `Task ${row.id} (${row.state}) · ${title(store, row.author)} → ${title(store, row.owner)}`,
        row.title,
        row.body,
        question && `Question: ${question}`,
        row.answers && `Answers: ${row.answers}`,
        row.result && `Result: ${row.result}`,
      ]
        .filter(Boolean)
        .join("\n\n");
      return { kind: "task", id: row.id, date: row.date, text };
    });
  const messages = store.db
    .prepare(
      `SELECT m.id, m.title, r.body, m.author, m.created_at AS date,
        (SELECT group_concat(x.recipient_id) FROM message_recipients x WHERE x.message_id=m.id) AS recipients
      FROM messages m JOIN revisions r ON r.message_id=m.id AND r.revision=m.revision
      WHERE m.kind='message' AND m.id NOT IN (SELECT id FROM turnless_tasks)
        AND (m.author IN (${mine})
          OR m.id IN (SELECT message_id FROM message_recipients WHERE recipient_id IN (${mine})))
        AND m.created_at>=? AND m.created_at<=?`,
    )
    .all(...ids, ...ids, since, until)
    .map((row) => ({
      kind: "message",
      id: row.id,
      date: row.date,
      text: `Message ${row.id} · ${title(store, row.author)} → ${(row.recipients ?? "")
        .split(",")
        .filter(Boolean)
        .map((id) => title(store, id))
        .join(", ")}\n\n${row.title}\n\n${row.body}`,
    }));
  const decisions = listDecisions(store, principal, {
    includeSuperseded: true,
    limit: 100,
    ...(query ? { query } : {}),
    ...(input.since === undefined ? {} : { since: input.since }),
  })
    .filter((d) => d.decidedAt <= until)
    .map((d) => ({
      kind: "decision",
      id: d.id,
      date: d.decidedAt,
      text: `Decision ${d.id} · ${d.decidedBy}${d.supersededBy ? ` (replaced by ${d.supersededBy})` : ""}: ${d.question ? `${d.question} → ` : ""}${d.text}${d.source ? ` [source: ${d.source}]` : ""}`,
    }));
  const needle = query.toLowerCase();
  const hits = [...tasks, ...messages, ...decisions]
    .filter(
      (item) => item.kind === "decision" || !needle || item.text.toLowerCase().includes(needle),
    )
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return {
    results: hits
      .slice(0, limit)
      .map((item) =>
        item.text.length > CUT
          ? { ...item, text: `${item.text.slice(0, CUT)} …(cut; read it with task.get or read)` }
          : item,
      ),
    ...(hits.length > limit
      ? { omitted: hits.length - limit, hint: "Narrow with query, since or until." }
      : {}),
  };
}

const VIEW_TASKS = 8;
const VIEW_LINE = 400;
// Sections cut, oldest line first, when the view must shrink: announcements, results,
// decisions, answers, then work handed out. Open tasks (section 0) always stay.
const VIEW_CUT_ORDER = [4, 2, 5, 3, 1];
const VIEW_CUT =
  "Older lines were cut to fit this delivery: task.get reads any task, history.search finds results and announcements, decision.list lists decisions.";
/** The view shows a week of announcements; older ones stay on the Board (list). */
const VIEW_ANNOUNCEMENT_MS = 7 * 24 * 60 * 60_000;

/**
 * "Where you are", for an agent whose CLI conversation is new or was just compacted:
 * open work, recent results, the user's recent answers, the week's announcements and
 * current decisions. One query, no model; a few KB at most.
 */
function whereYouAreSections(store, { actor, nativeThreadId, projectId }) {
  installDecisionSchema(store);
  const ids = [...new Set([actor, nativeThreadId].filter(Boolean))];
  const mine = ids.map(() => "?").join(",");
  const line = (text) => cut(oneLine(text ?? ""), VIEW_LINE);
  const open = store.db
    .prepare(
      `SELECT t.id, m.title, t.state, t.question, t.next_action FROM turnless_tasks t
      JOIN messages m ON m.id=t.id WHERE t.owner IN (${mine}) AND t.state!='done'
      ORDER BY t.updated_at DESC LIMIT 12`,
    )
    .all(...ids)
    .map((t) => {
      const question = t.question ? JSON.parse(t.question) : null;
      const waits = question
        ? ` — waiting on ${question.answerer === "human" ? ownerDisplayName(store) : title(store, question.answerer)}: ${line(question.text)}`
        : t.next_action
          ? ` — next: ${line(t.next_action)}`
          : "";
      return `- ${t.id} (${t.state}) ${line(t.title)}${waits}`;
    });
  const assigned = store.db
    .prepare(
      `SELECT t.id, m.title, t.state, t.owner FROM turnless_tasks t JOIN messages m ON m.id=t.id
      WHERE m.author IN (${mine}) AND t.owner NOT IN (${mine}) AND t.state!='done'
      ORDER BY t.updated_at DESC LIMIT 8`,
    )
    .all(...ids, ...ids)
    .map((t) => `- ${t.id} (${t.state}, ${title(store, t.owner)}) ${line(t.title)}`);
  const done = store.db
    .prepare(
      `SELECT t.id, m.title, t.result FROM turnless_tasks t JOIN messages m ON m.id=t.id
      WHERE t.owner IN (${mine}) AND t.state='done' AND t.result IS NOT NULL
      ORDER BY t.updated_at DESC LIMIT ${VIEW_TASKS}`,
    )
    .all(...ids)
    .map((t) => `- ${t.id} ${line(t.title)}: ${line(t.result)}`);
  const answers = store.db
    .prepare(
      `SELECT t.id, h.created_at, json_extract(h.payload,'$.answer') AS answer,
        json_extract(h.payload,'$.answeredBy.title') AS answered_by, t.question
      FROM history h JOIN turnless_tasks t ON t.id=h.message_id
      WHERE h.kind='task-answer' AND t.owner IN (${mine})
        AND json_extract(t.question,'$.answerer')='human'
      ORDER BY h.created_at DESC LIMIT 5`,
    )
    .all(...ids)
    .map(
      (a) =>
        `- ${String(a.created_at).slice(0, 10)} ${a.id}: ${a.answered_by ? `Answer from ${a.answered_by}: ` : ""}${line(a.answer)}`,
    );
  // Received, or still waiting for this agent's work elsewhere; the copies going
  // out with this delivery are in its messages instead.
  const weekAgo = new Date(Date.parse(store.now()) - VIEW_ANNOUNCEMENT_MS).toISOString();
  // fyi team messages wait in the digest, so they're listed from there.
  const digest = store.db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='turnless_message_digest'")
    .get();
  const announcements = store.db
    .prepare(
      `SELECT d.created_at AS at, r.body FROM turnless_message_deliveries d
      JOIN messages c ON c.id=d.message_id JOIN messages a ON a.id=c.parent_id
      JOIN revisions r ON r.message_id=a.id AND r.revision=a.revision
      WHERE d.recipient IN (${mine}) AND d.message_id LIKE '${ANNOUNCEMENT_COPY_PREFIX}%'
        AND d.created_at>=? AND (d.state='queued' OR d.settled_at IS NOT NULL)
      ${
        digest
          ? `UNION ALL SELECT g.created_at AS at, r.body FROM turnless_message_digest g
            JOIN messages c ON c.id=g.message_id JOIN messages a ON a.id=c.parent_id
            JOIN revisions r ON r.message_id=a.id AND r.revision=a.revision
            WHERE g.recipient IN (${mine}) AND g.message_id LIKE '${ANNOUNCEMENT_COPY_PREFIX}%'
              AND g.created_at>=?`
          : ""
      }
      ORDER BY at DESC LIMIT ${VIEW_TASKS}`,
    )
    .all(...ids, weekAgo, ...(digest ? [...ids, weekAgo] : []))
    .map((a) => `- ${String(a.at).slice(0, 10)}: ${line(a.body)}`);
  const decisions = store.db
    .prepare(
      `SELECT * FROM turnless_decisions d
      WHERE NOT EXISTS (SELECT 1 FROM turnless_decisions n WHERE n.replaces=d.id)
        AND (d.scope='company' OR d.scope=?) AND d.heading IS NULL
      ORDER BY d.decided_at DESC LIMIT 15`,
    )
    .all(projectId ?? "")
    .map((row) => decisionView(store, row))
    .map((d) => `- ${d.id} ${String(d.decidedAt).slice(0, 10)} ${d.decidedBy}: ${line(d.text)}`);
  return [
    ["Your open tasks:", open],
    ["Open tasks you assigned:", assigned],
    ["Your recent results:", done],
    [`${ownerDisplayName(store)}'s recent answers to you:`, answers],
    ["Announcements to you this past week:", announcements],
    ["Current decisions (company and your project):", decisions],
  ];
}

/** 32 bits of a view line's SHA-256: enough to tell this seat's few dozen lines apart. */
const viewLineHash = (heading, row) =>
  createHash("sha256").update(`${heading}\n${row}`).digest("hex").slice(0, 8);

const renderSections = (sections) =>
  sections
    .filter(([, rows]) => rows.length)
    .map(([heading, rows]) => `${heading}\n${rows.join("\n")}`)
    .join("\n\n");

/**
 * "Where you are" for a task delivery. With no `seen` (a new or compacted
 * conversation) it is the full view. Given the line hashes the conversation last
 * saw, it is only the lines new since then, or one line saying nothing changed.
 * `seen` in the result is what to record as shown.
 */
export function whereYouAreView(store, who, seen, room = Infinity) {
  const sections = whereYouAreSections(store, who);
  const owner = ownerDisplayName(store);
  const known = new Set(seen ?? []);
  const shown = sections.map(([heading, rows]) => [
    heading,
    seen ? rows.filter((row) => !known.has(viewLineHash(heading, row))) : [...rows],
  ]);
  const frame = (cut) => {
    const body = renderSections(shown) + (cut ? `\n\n${VIEW_CUT}` : "");
    if (!seen)
      return `Where you are (from your Board record; your conversation was new or compacted)\n\n${
        body || "No Board record yet."
      }\n\nBefore asking ${owner} or redoing work, look things up: history.search (your tasks, messages and decisions, verbatim; source "thread" searches your own conversation) and decision.list.\n\n---\n\n`;
    return body
      ? `Where you are: changes since this conversation last saw it\n\n${body}\n\n---\n\n`
      : "Where you are: nothing changed since this conversation last saw it.\n\n";
  };
  // Too long for the delivery: drop the oldest lines, never the open tasks.
  let cut = false;
  for (const index of VIEW_CUT_ORDER)
    while (shown[index]?.[1].length && frame(cut).length > room) {
      shown[index][1].pop();
      cut = true;
    }
  const kept = new Set(
    shown.flatMap(([heading, rows]) => rows.map((row) => viewLineHash(heading, row))),
  );
  return {
    text: frame(cut),
    // A cut line was never seen, so the next delivery offers it again.
    seen: sections.flatMap(([heading, rows]) =>
      rows
        .map((row) => viewLineHash(heading, row))
        .filter((hash) => known.has(hash) || kept.has(hash)),
    ),
  };
}

export function whereYouAre(store, who) {
  return whereYouAreView(store, who).text;
}

const threadOfActor = (store, actor) =>
  store.db
    .prepare("SELECT native_thread_id AS id FROM turnless_task_members WHERE actor=? LIMIT 1")
    .get(actor)?.id ?? null;

/**
 * The same record as whereYouAre, as fields for a person's Memory screen: no IDs,
 * no instructions, nothing addressed to the agent. Assigned work with the same
 * title and owner is grouped with a count.
 */
export function memoryView(store, { actor, nativeThreadId, projectId }) {
  installDecisionSchema(store);
  const ids = [...new Set([actor, nativeThreadId].filter(Boolean))];
  const mine = ids.map(() => "?").join(",");
  const line = (text) => cut(oneLine(text ?? ""), VIEW_LINE);
  const open = store.db
    .prepare(
      `SELECT t.id, m.title, t.state, t.question, t.updated_at AS at FROM turnless_tasks t
      JOIN messages m ON m.id=t.id WHERE t.owner IN (${mine}) AND t.state!='done'
      ORDER BY t.updated_at DESC LIMIT 12`,
    )
    .all(...ids)
    .map((t) => {
      const question = t.question ? JSON.parse(t.question) : null;
      return {
        title: line(t.title),
        state: t.state,
        at: t.at,
        waitingOn: question
          ? question.answerer === "human"
            ? { human: true }
            : question.answerer
              ? {
                  human: false,
                  name: title(store, question.answerer),
                  threadId: threadOfActor(store, question.answerer),
                }
              : null
          : null,
      };
    });
  const handed = new Map();
  for (const t of store.db
    .prepare(
      `SELECT m.title, t.state, t.owner, t.updated_at AS at FROM turnless_tasks t
      JOIN messages m ON m.id=t.id
      WHERE m.author IN (${mine}) AND t.owner NOT IN (${mine}) AND t.state!='done'
      ORDER BY t.updated_at DESC LIMIT 40`,
    )
    .all(...ids, ...ids)) {
    const key = JSON.stringify([t.title, t.owner]);
    const seen = handed.get(key);
    if (seen) seen.count += 1;
    else
      handed.set(key, {
        title: line(t.title),
        state: t.state,
        at: t.at,
        count: 1,
        owner: { name: title(store, t.owner), threadId: threadOfActor(store, t.owner) },
      });
  }
  const finished = store.db
    .prepare(
      `SELECT m.title, t.result, t.updated_at AS at FROM turnless_tasks t JOIN messages m ON m.id=t.id
      WHERE t.owner IN (${mine}) AND t.state='done' AND t.result IS NOT NULL
      ORDER BY t.updated_at DESC LIMIT ${VIEW_TASKS}`,
    )
    .all(...ids)
    .map((t) => ({ title: line(t.title), result: line(t.result), at: t.at }));
  const answers = store.db
    .prepare(
      `SELECT m.title, h.created_at AS at, json_extract(h.payload,'$.answer') AS answer,
        json_extract(h.payload,'$.answeredBy.title') AS answered_by
      FROM history h JOIN turnless_tasks t ON t.id=h.message_id JOIN messages m ON m.id=t.id
      WHERE h.kind='task-answer' AND t.owner IN (${mine})
        AND json_extract(t.question,'$.answerer')='human'
      ORDER BY h.created_at DESC LIMIT 5`,
    )
    .all(...ids)
    .map((a) => ({
      title: line(a.title),
      answer: a.answered_by ? `Answer from ${a.answered_by}: ${line(a.answer)}` : line(a.answer),
      at: a.at,
    }));
  const decisions = store.db
    .prepare(
      `SELECT * FROM turnless_decisions d
      WHERE NOT EXISTS (SELECT 1 FROM turnless_decisions n WHERE n.replaces=d.id)
        AND (d.scope='company' OR d.scope=?)
      ORDER BY d.decided_at DESC LIMIT 15`,
    )
    .all(projectId ?? "")
    .map((row) => humanDecisionView(store, row))
    .map((d) => ({ id: d.id, text: line(d.text), byHuman: d.byHuman, decidedAt: d.decidedAt }));
  return {
    working: open.filter((t) => t.state === "working"),
    waiting: open.filter((t) => t.state === "waiting"),
    queued: open.filter((t) => t.state === "queued"),
    handed: [...handed.values()],
    finished,
    answers,
    decisions,
  };
}

/** Every decision for the user's Memory screen, newest first; replaced ones only when asked. */
export function boardDecisions(store, { includeSuperseded = false } = {}) {
  installDecisionSchema(store);
  return store.db
    .prepare(
      `SELECT * FROM turnless_decisions d
      WHERE (?=1 OR NOT EXISTS (SELECT 1 FROM turnless_decisions n WHERE n.replaces=d.id))
      ORDER BY d.decided_at DESC, d.rowid DESC LIMIT 500`,
    )
    .all(includeSuperseded ? 1 : 0)
    .map((row) => humanDecisionView(store, row));
}

const MEMORY_LIMIT = 50;
const MEMORY_CUT = 6000;

/**
 * the user's Memory search: the whole Board record (tasks with their questions, answers and
 * results, messages and decisions), verbatim, newest first. `threadId` is the thread to
 * open: a task's owner, a message's author.
 */
export function searchBoard(store, { query = "", kind } = {}) {
  installDecisionSchema(store);
  const needle = query.trim().toLowerCase();
  const like = `%${needle}%`;
  const threadOf = (actor) => threadOfActor(store, actor);
  // Answers in one pass: history has no index on message_id, so a per-task lookup
  // would scan it once per task.
  const answers = new Map();
  for (const row of store.db
    .prepare(
      `SELECT message_id AS id, json_extract(payload,'$.answer') AS answer,
        json_extract(payload,'$.answeredBy.title') AS answered_by FROM history WHERE kind='task-answer'`,
    )
    .all())
    if (typeof row.answer === "string")
      answers.set(row.id, [
        ...(answers.get(row.id) ?? []),
        row.answered_by ? `Answer from ${row.answered_by}: ${row.answer}` : row.answer,
      ]);
  const answered = needle
    ? [...answers].filter(([, list]) => list.join("\n").toLowerCase().includes(needle))
    : [];
  const tasks = store.db
    .prepare(
      `SELECT t.id, m.title, r.body, t.state, t.question, t.result, t.owner, m.author,
        t.updated_at AS date
      FROM turnless_tasks t JOIN messages m ON m.id=t.id
      JOIN revisions r ON r.message_id=m.id AND r.revision=m.revision
      WHERE ?='' OR lower(m.title || char(10) || r.body || char(10) || coalesce(t.question,'')
        || char(10) || coalesce(t.result,'')) LIKE ?
        OR t.id IN (SELECT value FROM json_each(?))
      ORDER BY t.updated_at DESC LIMIT ?`,
    )
    .all(needle, like, JSON.stringify(answered.map(([id]) => id)), MEMORY_LIMIT + 1)
    .map((row) => {
      const question = row.question ? JSON.parse(row.question).text : null;
      const given = answers.get(row.id)?.join("\n");
      const text = [
        `Task ${row.id} (${row.state}) · ${title(store, row.author)} → ${title(store, row.owner)}`,
        row.title,
        row.body,
        question && `Question: ${question}`,
        given && `Answers: ${given}`,
        row.result && `Result: ${row.result}`,
      ]
        .filter(Boolean)
        .join("\n\n");
      return {
        kind: "task",
        id: row.id,
        date: row.date,
        text,
        threadId: threadOf(row.owner),
        title: oneLine(row.title),
        state: row.state,
        from: { name: title(store, row.author), threadId: threadOf(row.author) },
        to: { name: title(store, row.owner), threadId: threadOf(row.owner) },
        snippet: snippetOf([row.result, given, question, row.body], needle),
      };
    });
  const messages = store.db
    .prepare(
      `SELECT m.id, m.title, r.body, m.author, m.created_at AS date,
        (SELECT group_concat(x.recipient_id) FROM message_recipients x WHERE x.message_id=m.id) AS recipients
      FROM messages m JOIN revisions r ON r.message_id=m.id AND r.revision=m.revision
      WHERE m.kind='message' AND m.id NOT IN (SELECT id FROM turnless_tasks)
        AND m.id NOT LIKE '${ANNOUNCEMENT_COPY_PREFIX}%'
        AND m.id NOT LIKE 'turnless-meeting-copy:%'
        AND (?='' OR lower(m.title || char(10) || r.body) LIKE ?)
      ORDER BY m.created_at DESC LIMIT ?`,
    )
    .all(needle, like, MEMORY_LIMIT + 1)
    .map((row) => ({
      kind: "message",
      id: row.id,
      date: row.date,
      threadId: threadOf(row.author),
      title: oneLine(row.title),
      from: { name: title(store, row.author), threadId: threadOf(row.author) },
      to:
        (row.recipients ?? "")
          .split(",")
          .filter(Boolean)
          .map((id) => ({ name: title(store, id), threadId: threadOf(id) }))[0] ?? null,
      snippet: snippetOf([row.body], needle),
      text: `Message · ${title(store, row.author)} → ${(row.recipients ?? "")
        .split(",")
        .filter(Boolean)
        .map((id) => title(store, id))
        .join(", ")}\n\n${row.title}\n\n${row.body}`,
    }));
  const decisions = boardDecisions(store, { includeSuperseded: true })
    .filter(
      (d) =>
        !needle || `${d.text} ${d.question ?? ""} ${d.source ?? ""}`.toLowerCase().includes(needle),
    )
    .map((d) => ({
      kind: "decision",
      id: d.id,
      date: d.decidedAt,
      threadId: null,
      title: oneLine(d.text),
      byHuman: d.byHuman,
      from: d.byHuman ? null : { name: d.decidedBy, threadId: null },
      snippet: "",
      text: `Decision ${d.id} · ${d.decidedBy}${d.supersededBy ? ` (replaced by ${d.supersededBy})` : ""}: ${d.question ? `${d.question} → ` : ""}${d.text}${d.source ? ` [source: ${d.source}]` : ""}`,
    }));
  const hits = [...tasks, ...messages, ...decisions]
    .filter((item) => kind === undefined || item.kind === kind)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return {
    results: hits
      .slice(0, MEMORY_LIMIT)
      .map((item) =>
        item.text.length > MEMORY_CUT
          ? { ...item, text: `${item.text.slice(0, MEMORY_CUT)} …(cut)` }
          : item,
      ),
    ...(hits.length > MEMORY_LIMIT ? { omitted: hits.length - MEMORY_LIMIT } : {}),
  };
}
