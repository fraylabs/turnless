// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/**
 * Hides anything that looks like a credential before Board text reaches a screen: API
 * keys and tokens by their known shapes, `password=`-style values, credentials in URLs,
 * private key blocks, and long mixed letter-and-digit strings. Plain hex (commit hashes,
 * SHA-256) stays, unless a label says it's a secret ("token: 3f9a…", "api key 3f9a…").
 */
const MASK = "••••";

const hide = (value: string) => `${value.slice(0, 4)}${MASK}`;

const SHAPES: ReadonlyArray<RegExp> = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|rk|pk|whsec)_[A-Za-z0-9_-]{12,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bA(?:KIA|SIA)[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

const LABELLED =
  /\b(password|passwd|passphrase|secret|token|api[_ -]?key|access[_ -]?key|secret[_ -]?key|private[_ -]?key|client[_ -]?secret|bearer)(\s*[:=]\s*|\s+(?:is\s+|was\s+)?)(["']?)([^\s"',;]{8,})/gi;

// user:password@ in a URL; the user name stays.
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)([^\s@/]+)@/gi;

// The looser forms ("api key 3f9a…", "secret is 3f9a…") mask only values that look like
// a secret, so ordinary prose after them reads as written.
const looksSecret = (value: string) => /\d/.test(value) && value.length >= 12;
const looseForm = (label: string, gap: string) => / /.test(label) || /\b(?:is|was)\s/i.test(gap);

// 32+ characters mixing letters and digits; pure hex is left alone (hashes, IDs).
const LONG = /\b(?=[A-Za-z0-9+/_-]*[A-Za-z])(?=[A-Za-z0-9+/_-]*[0-9])[A-Za-z0-9+/_-]{32,}\b/g;

// Board IDs and slugs (`ping-claude-2026-10-06T04-20-00Z`, `memory-trial-seat-1`) are
// short words joined by dashes, often with a date stamp; secrets are not.
const isBoardSlug = (value: string) =>
  /\d{4}-\d{2}-\d{2}/.test(value) ||
  (value.split(/[-_]/).length >= 4 && value.split(/[-_]/).every((part) => part.length <= 16));

// URL and file paths ("example/project/actions/runs/37607043950"): short slash-separated
// segments, at least two of them plain words. Base64 secrets don't read like that.
const isPath = (value: string) => {
  const segments = value.split("/");
  return (
    segments.length >= 3 &&
    segments.every((segment) => segment.length <= 24) &&
    segments.filter((segment) => /^[A-Za-z][a-z-]{2,}$/.test(segment)).length >= 2
  );
};

export function maskSecrets(text: string): string {
  let out = text;
  for (const shape of SHAPES) out = out.replace(shape, hide);
  out = out.replace(URL_CREDENTIALS, (_match, prefix: string) => `${prefix}${MASK}@`);
  out = out.replace(LABELLED, (match, label: string, gap: string, quote: string, value: string) =>
    !looseForm(label, gap) || looksSecret(value) ? `${label}${gap}${quote}${hide(value)}` : match,
  );
  return out.replace(LONG, (value) =>
    /^[0-9a-f-]+$/i.test(value) || isBoardSlug(value) || isPath(value) ? value : hide(value),
  );
}
