// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";

const seatId = (value) => typeof value === "string" && value.length <= 200 && /^\S+$/.test(value);

export function readPrivateJsonFile(filename, what = "Company seat settings") {
  const local = NodeFS.lstatSync(filename, { throwIfNoEntry: false });
  if (!local) return undefined;
  if (!local.isFile() || (local.mode & 0o077) !== 0 || NodeFS.realpathSync(filename) !== filename)
    throw Error(`${what} must be a private regular file`);
  return JSON.parse(NodeFS.readFileSync(filename, "utf8"));
}

export function readCompanyServiceSeats(root) {
  const filename = NodePath.join(root, "company", "service-seats.json");
  const settings = readPrivateJsonFile(filename);
  if (settings === undefined) return {};
  if (
    !settings ||
    typeof settings !== "object" ||
    Array.isArray(settings) ||
    Object.entries(settings).some(([key, value]) =>
      key === "renderLoginDigest"
        ? typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)
        : !["recovery", "vault", "renderProbe"].includes(key) || !seatId(value),
    )
  )
    throw Error("Company service seat settings are invalid");
  return settings;
}

const meetingProfileFile = "meeting-profile.json";
const mailCodeConnectionFile = "mail-code-connection.json";

function validateMeetingProfile(value) {
  if (
    typeof value?.displayName !== "string" ||
    !value.displayName.trim() ||
    value.displayName.length > 100 ||
    /[\r\n]/.test(value.displayName) ||
    !Array.isArray(value.aliases) ||
    value.aliases.length > 20 ||
    value.aliases.some(
      (alias) => typeof alias !== "string" || !/^[\p{L}\p{N}_-]{1,100}$/u.test(alias),
    )
  )
    throw Error("Company meeting profile is invalid");
  return { displayName: value.displayName.trim(), aliases: [...new Set(value.aliases)] };
}

function validateMailCodeConnection(value) {
  if (
    typeof value?.connection !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,79}$/.test(value.connection) ||
    typeof value.inboxId !== "string" ||
    !/^eml_[a-zA-Z0-9]+$/.test(value.inboxId)
  )
    throw Error("Company mail-code connection settings are invalid");
  return { connection: value.connection, inboxId: value.inboxId };
}

export function readCompanyMeetingProfile(root) {
  const value = readPrivateJsonFile(NodePath.join(root, "company", meetingProfileFile));
  return value === undefined ? undefined : validateMeetingProfile(value);
}

export function readCompanyMailCodeConnection(root) {
  const value = readPrivateJsonFile(NodePath.join(root, "company", mailCodeConnectionFile));
  return value === undefined ? undefined : validateMailCodeConnection(value);
}

// Link a complete private file into place, so retries and concurrent setup
// cannot overwrite an administrator's settings or leave a partial public file.
function seedPrivateFile(root, name, value) {
  const company = NodePath.join(root, "company");
  const filename = NodePath.join(company, name);
  if (!NodePath.isAbsolute(root) || NodeFS.realpathSync(root) !== root)
    throw Error("Company storage must be a local directory");
  NodeFS.mkdirSync(company, { recursive: true, mode: 0o700 });
  if (NodeFS.realpathSync(company) !== company) throw Error("Company storage is redirected");
  if (readPrivateJsonFile(filename) !== undefined) return false;
  const pending = NodePath.join(company, `.${name}.${NodeCrypto.randomUUID()}.pending`);
  NodeFS.writeFileSync(pending, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
  try {
    NodeFS.linkSync(pending, filename);
    return true;
  } catch (error) {
    if (error?.code === "EEXIST" && readPrivateJsonFile(filename) !== undefined) return false;
    throw error;
  } finally {
    NodeFS.unlinkSync(pending);
  }
}

export function seedCompanyIssueLead(root, lead) {
  if (!seatId(lead)) throw Error("Choose a company issue lead by seat ID");
  return seedPrivateFile(root, "issues.json", { lead });
}

/** One-time setup for an existing company. Existing settings take precedence. */
export function seedCompanySeatSettings(
  root,
  { lead, recovery, vault, renderProbe, renderLoginDigest, meetingProfile, mailCodeConnection },
) {
  if (![lead, recovery, vault].every(seatId))
    throw Error("Choose the issue lead, recovery seat, and vault seat by ID");
  if (
    (renderProbe !== undefined || renderLoginDigest !== undefined) &&
    (!seatId(renderProbe) ||
      typeof renderLoginDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(renderLoginDigest))
  )
    throw Error("Supply the diagnostic seat ID and its login path fingerprint together");
  const profile = meetingProfile === undefined ? undefined : validateMeetingProfile(meetingProfile);
  const mailCodes =
    mailCodeConnection === undefined ? undefined : validateMailCodeConnection(mailCodeConnection);
  seedCompanyIssueLead(root, lead);
  seedPrivateFile(root, "service-seats.json", { recovery, vault, renderProbe, renderLoginDigest });
  if (profile) seedPrivateFile(root, meetingProfileFile, profile);
  if (mailCodes) seedPrivateFile(root, mailCodeConnectionFile, mailCodes);
}
