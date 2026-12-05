// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// A pack is bounded UTF-8 data. Reading it never executes content or extracts
// an archive onto the host filesystem. Both source forms share validation.
import starterSnapshot from "./bundled-starter.json" with { type: "json" };
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";

const MAX_FILE = 1024 * 1024;
const MAX_TOTAL = 16 * MAX_FILE;
const MAX_ZIP = 20 * MAX_FILE;
const MAX_FILES = 1000;
const slug = /^[a-z0-9][a-z0-9-]{0,63}$/;
const fail = (message) => {
  throw Error(`This pack can't be installed: ${message}`);
};
const check = (value, message) => {
  if (!value) fail(message);
};
const own = (value, required, optional = []) => {
  check(value && typeof value === "object" && !Array.isArray(value), "invalid manifest object.");
  check(
    required.every((key) => Object.hasOwn(value, key)),
    "a required manifest field is missing.",
  );
  check(
    Object.keys(value).every((key) => [...required, ...optional].includes(key)),
    "unsupported manifest fields.",
  );
};
const text = (value, max, name) =>
  check(
    typeof value === "string" &&
      value.trim().length > 0 &&
      value.length <= max &&
      !value.includes("\0"),
    `invalid ${name}.`,
  );
const list = (value, max, name) =>
  check(Array.isArray(value) && value.length <= max, `too many or invalid ${name}.`);
const id = (value) => check(typeof value === "string" && slug.test(value), "invalid local ID.");
const unique = (items, name) => check(new Set(items).size === items.length, `duplicate ${name}.`);
function safePath(value) {
  text(value, 500, "file path");
  check(
    !value.includes("\\") && !value.startsWith("/") && !value.includes(":"),
    "file paths must be relative.",
  );
  check(
    value
      .split("/")
      .every((part) => part && part !== "." && part !== ".." && !/[\x00-\x1f\x7f]/.test(part)),
    "unsafe file path.",
  );
  return value;
}
function decode(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail("content must be UTF-8 text.");
  }
}
function addFile(files, name, bytes) {
  safePath(name);
  check(files.size < MAX_FILES, "too many files.");
  check(
    ![...files.keys()].some((key) => key.toLowerCase() === name.toLowerCase()),
    "duplicate or case-colliding file paths.",
  );
  check(bytes.length <= MAX_FILE, "a content file is larger than 1 MiB.");
  check(
    [...files.values()].reduce((size, item) => size + Buffer.byteLength(item), bytes.length) <=
      MAX_TOTAL,
    "unpacked content is larger than 16 MiB.",
  );
  files.set(name, decode(bytes));
}
function readOrdinary(file, max, prior) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    check(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.size <= max &&
        (!prior || (stat.dev === prior.dev && stat.ino === prior.ino)),
      "content changed or is not an ordinary bounded file.",
    );
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function readFolder(source) {
  const root = fs.realpathSync(source);
  const files = new Map();
  let entries = 0;
  function visit(folder) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      check(++entries <= MAX_FILES, "too many filesystem entries.");
      const file = path.join(folder, entry.name);
      safePath(path.relative(root, file).split(path.sep).join("/"));
      const stat = fs.lstatSync(file);
      check(!stat.isSymbolicLink(), "links are not allowed.");
      if (stat.isDirectory()) visit(file);
      else {
        check(stat.isFile() && stat.nlink === 1, "only ordinary files are allowed.");
        check(stat.size <= MAX_FILE, "a content file is larger than 1 MiB.");
        addFile(
          files,
          path.relative(root, file).split(path.sep).join("/"),
          readOrdinary(file, MAX_FILE, stat),
        );
      }
    }
  }
  visit(root);
  return files;
}
const crcTable = Array.from({ length: 256 }, (_, i) => {
  let value = i;
  for (let j = 0; j < 8; j++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 255] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}
function readZip(source) {
  const size = fs.statSync(source).size;
  check(size >= 22 && size <= MAX_ZIP, "ZIP must be at most 20 MiB.");
  const zip = readOrdinary(source, MAX_ZIP);
  let end = -1;
  for (let p = zip.length - 22; p >= Math.max(0, zip.length - 65557); p--)
    if (zip.readUInt32LE(p) === 0x06054b50 && p + 22 + zip.readUInt16LE(p + 20) === zip.length) {
      end = p;
      break;
    }
  check(end >= 0, "invalid ZIP directory.");
  check(
    zip.readUInt16LE(end + 4) === 0 &&
      zip.readUInt16LE(end + 6) === 0 &&
      zip.readUInt16LE(end + 8) === zip.readUInt16LE(end + 10),
    "multipart ZIP is unsupported.",
  );
  const count = zip.readUInt16LE(end + 10);
  const start = zip.readUInt32LE(end + 16);
  check(
    count > 0 &&
      count <= MAX_FILES &&
      count !== 0xffff &&
      start !== 0xffffffff &&
      start + zip.readUInt32LE(end + 12) === end,
    "invalid or oversized ZIP directory.",
  );
  const files = new Map();
  const names = new Set();
  let offset = start;
  let total = 0;
  for (let i = 0; i < count; i++) {
    check(offset + 46 <= end && zip.readUInt32LE(offset) === 0x02014b50, "invalid ZIP entry.");
    const flags = zip.readUInt16LE(offset + 8);
    const method = zip.readUInt16LE(offset + 10);
    const crc = zip.readUInt32LE(offset + 16);
    const compressed = zip.readUInt32LE(offset + 20);
    const expanded = zip.readUInt32LE(offset + 24);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const local = zip.readUInt32LE(offset + 42);
    const mode = zip.readUInt32LE(offset + 38) >>> 16;
    check(zip.readUInt16LE(offset + 6) <= 20, "ZIP64 or newer ZIP features are unsupported.");
    check(
      !(flags & ~0x80e) && [0, 8].includes(method) && zip.readUInt16LE(offset + 34) === 0,
      "encrypted or unsupported ZIP entry.",
    );
    check(offset + 46 + nameLength + extraLength + commentLength <= end, "truncated ZIP entry.");
    const name = decode(zip.subarray(offset + 46, offset + 46 + nameLength));
    const directory = name.endsWith("/");
    safePath(directory ? name.slice(0, -1) : name);
    check(!names.has(name.toLowerCase()), "duplicate ZIP names.");
    names.add(name.toLowerCase());
    const kind = mode & 0xf000;
    check(
      kind === 0 || kind === (directory ? 0x4000 : 0x8000),
      "ZIP links or special files are not allowed.",
    );
    check(
      expanded <= MAX_FILE &&
        compressed <= MAX_ZIP &&
        expanded !== 0xffffffff &&
        compressed !== 0xffffffff &&
        local + 30 <= start,
      "invalid ZIP sizes.",
    );
    total += expanded;
    check(total <= MAX_TOTAL, "unpacked content is larger than 16 MiB.");
    check(zip.readUInt16LE(local + 4) <= 20, "ZIP64 or newer ZIP features are unsupported.");
    check(
      zip.readUInt32LE(local) === 0x04034b50 &&
        zip.readUInt16LE(local + 6) === flags &&
        zip.readUInt16LE(local + 8) === method,
      "ZIP headers disagree.",
    );
    const localNameLength = zip.readUInt16LE(local + 26);
    const dataOffset = local + 30 + localNameLength + zip.readUInt16LE(local + 28);
    check(
      dataOffset + compressed <= start &&
        decode(zip.subarray(local + 30, local + 30 + localNameLength)) === name,
      "invalid ZIP content path.",
    );
    if (!(flags & 8))
      check(
        zip.readUInt32LE(local + 14) === crc &&
          zip.readUInt32LE(local + 18) === compressed &&
          zip.readUInt32LE(local + 22) === expanded,
        "ZIP sizes disagree.",
      );
    // Do not accept a ZIP64 extra field even when small sentinel-free sizes were supplied.
    for (const [from, length] of [
      [offset + 46 + nameLength, extraLength],
      [local + 30 + localNameLength, zip.readUInt16LE(local + 28)],
    ]) {
      let p = from;
      while (p < from + length) {
        check(p + 4 <= from + length, "truncated ZIP extra field.");
        const kind = zip.readUInt16LE(p),
          n = zip.readUInt16LE(p + 2);
        check(kind !== 1 && p + 4 + n <= from + length, "ZIP64 or invalid ZIP extra field.");
        p += 4 + n;
      }
    }
    const data = zip.subarray(dataOffset, dataOffset + compressed);
    const bytes =
      method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(1, expanded) });
    check(bytes.length === expanded && crc32(bytes) === crc, "ZIP checksum or size is incorrect.");
    if (directory) check(bytes.length === 0, "ZIP directory contains data.");
    else addFile(files, name, bytes);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  check(offset === end, "unexpected ZIP directory content.");
  return files;
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
}
export function validatePack(files) {
  check(
    files instanceof Map && files.size > 0 && files.size <= MAX_FILES,
    "too many or invalid content files.",
  );
  let bytes = 0;
  const prefixes = new Map();
  for (const [name, value] of files) {
    safePath(name);
    check(
      typeof value === "string" && Buffer.byteLength(value) <= MAX_FILE,
      "invalid or oversized content file.",
    );
    bytes += Buffer.byteLength(value);
    check(bytes <= MAX_TOTAL, "unpacked content is larger than 16 MiB.");
    const parts = name.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/"),
        lower = prefix.toLowerCase();
      check(
        !prefixes.has(lower) || prefixes.get(lower) === prefix,
        "case-colliding content paths.",
      );
      prefixes.set(lower, prefix);
    }
  }
  check(files.has("pack.json"), "pack.json must be at the root.");
  let pack;
  try {
    pack = JSON.parse(files.get("pack.json"));
  } catch {
    return fail("pack.json is not valid JSON.");
  }
  own(
    pack,
    [
      "format",
      "formatVersion",
      "id",
      "version",
      "name",
      "description",
      "company",
      "teams",
      "agents",
      "skills",
      "setup",
      "integrations",
    ],
    ["documents"],
  );
  check(
    pack.format === "turnless.company-pack" && pack.formatVersion === 1,
    "unsupported format version.",
  );
  id(pack.id);
  check(
    typeof pack.version === "string" && /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(pack.version),
    "invalid pack version.",
  );
  text(pack.name, 100, "pack name");
  text(pack.description, 2000, "description");
  own(pack.company, ["name", "decisions"], ["basics"]);
  text(pack.company.name, 100, "company name");
  list(pack.company.decisions, 200, "decisions");
  const used = new Set(["pack.json"]);
  const content = (name, max = MAX_FILE) => {
    safePath(name);
    check(files.has(name), `missing content file ${name}.`);
    check(Buffer.byteLength(files.get(name)) <= max, `content file ${name} exceeds its limit.`);
    used.add(name);
    return files.get(name);
  };
  if (pack.documents !== undefined) {
    list(pack.documents, 20, "documents");
    unique(pack.documents, "document paths");
    for (const document of pack.documents) content(document);
  }
  if (pack.company.basics !== undefined)
    check(content(pack.company.basics).length <= 4000, "company basics exceed 4,000 characters.");
  for (const decision of pack.company.decisions) {
    own(decision, ["id", "text"]);
    id(decision.id);
    text(decision.text, 250, "decision");
  }
  unique(
    pack.company.decisions.map((d) => d.id),
    "decision IDs",
  );
  list(pack.teams, 32, "working folders");
  check(pack.teams.length > 0, "a working folder is required.");
  for (const team of pack.teams) {
    own(team, ["id", "name", "folder"]);
    id(team.id);
    id(team.folder);
    text(team.name, 100, "working folder name");
  }
  unique(
    pack.teams.map((t) => t.id),
    "working folder IDs",
  );
  unique(
    pack.teams.map((t) => t.folder),
    "working folder paths",
  );
  list(pack.agents, 100, "characters");
  check(pack.agents.length > 0, "a character is required.");
  for (const agent of pack.agents) {
    own(agent, ["id", "name", "team", "role", "reportsTo", "purpose", "brief"], ["notes"]);
    id(agent.id);
    text(agent.name, 100, "character name");
    text(agent.purpose, 2000, "character purpose");
    check(
      pack.teams.some((t) => t.id === agent.team),
      "a character references a missing working folder.",
    );
    check(["owner", "worker", "service"].includes(agent.role), "unsupported character role.");
    check(
      agent.reportsTo === null
        ? agent.role === "owner"
        : pack.agents.some((a) => a.id === agent.reportsTo),
      "invalid reporting reference.",
    );
    content(agent.brief, 64 * 1024);
    if (agent.notes !== undefined) content(agent.notes, 15 * 1024);
  }
  unique(
    pack.agents.map((a) => a.id),
    "character IDs",
  );
  check(
    pack.agents.some((a) => a.role === "owner" && a.reportsTo === null),
    "a character with the owner role and no reporting reference is required.",
  );
  for (const agent of pack.agents) {
    const seen = new Set();
    let current = agent;
    while (current) {
      check(!seen.has(current.id), "reporting references form a cycle.");
      seen.add(current.id);
      current = pack.agents.find((a) => a.id === current.reportsTo);
    }
  }
  list(pack.skills, 100, "skills");
  for (const skill of pack.skills) {
    own(skill, ["id", "path", "agents"]);
    id(skill.id);
    safePath(skill.path);
    list(skill.agents, 100, "character assignments for a skill");
    check(
      skill.agents.length > 0 &&
        skill.agents.every((a) => pack.agents.some((agent) => agent.id === a)),
      "each skill must be assigned to at least one character listed in the pack.",
    );
    content(`${skill.path}/SKILL.md`);
    for (const name of files.keys()) if (name.startsWith(skill.path + "/")) content(name);
  }
  unique(
    pack.skills.map((s) => s.id),
    "skill IDs",
  );
  list(pack.setup, 100, "setup items");
  for (const step of pack.setup) {
    own(step, ["id", "title", "description"]);
    id(step.id);
    text(step.title, 100, "setup title");
    text(step.description, 2000, "setup description");
  }
  unique(
    pack.setup.map((s) => s.id),
    "setup IDs",
  );
  list(pack.integrations, 100, "integrations");
  for (const integration of pack.integrations) {
    own(integration, ["id", "name", "description", "required"], ["url"]);
    id(integration.id);
    text(integration.name, 100, "integration name");
    text(integration.description, 2000, "integration description");
    check(typeof integration.required === "boolean", "required must be boolean.");
    if (integration.url !== undefined) {
      let url;
      try {
        url = new URL(integration.url);
      } catch {
        fail("invalid integration URL.");
      }
      check(
        url.protocol === "https:" && !url.username && !url.password,
        "integration URLs must be HTTPS without credentials.",
      );
    }
  }
  unique(
    pack.integrations.map((i) => i.id),
    "integration IDs",
  );
  check(
    [...files.keys()].every((name) => used.has(name)),
    "undeclared content files.",
  );
  const source =
    JSON.stringify(canonical(pack)) +
    [...files]
      .filter(([name]) => name !== "pack.json")
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, value]) => `\n${name}\0${createHash("sha256").update(value).digest("hex")}`)
      .join("");
  return {
    manifest: pack,
    files: Object.fromEntries(files),
    digest: createHash("sha256").update(source).digest("hex"),
  };
}
export function readPack(source) {
  check(typeof source === "string" && path.isAbsolute(source), "choose a local folder or ZIP.");
  const stat = fs.lstatSync(source);
  check(!stat.isSymbolicLink(), "links are not allowed.");
  check(stat.isDirectory() || stat.isFile(), "choose a folder or ZIP.");
  return validatePack(stat.isDirectory() ? readFolder(source) : readZip(source));
}

export function readBundledStarter() {
  return validatePack(new Map(Object.entries(starterSnapshot.files)));
}
