// Seat-scoped ActAs vault client. Secret values stay between this process and
// Turnless' local custody broker; never log them or send them through MCP.
export class VaultError extends Error {}
const fail = message => { throw new VaultError(message); };
let cachedConnection;

function brokerEndpoint(value) {
  if (typeof value !== 'string') fail('Turnless ActAs vault access is unavailable for this seat.');
  let url;
  try { url = new URL(value); } catch { fail('Turnless ActAs vault endpoint is invalid.'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/vault')
    fail('Turnless ActAs vault endpoint must be the local custody route.');
  return url.href;
}

export async function connection() {
  if (cachedConnection) return cachedConnection;
  const brokerUrl = process.env.TURNLESS_ACTAS_VAULT_URL;
  const token = process.env.TURNLESS_ACTAS_VAULT_TOKEN;
  if (typeof brokerUrl !== 'string' || typeof token !== 'string' || !/^[A-Za-z0-9._-]{40,512}$/.test(token)) {
    delete process.env.TURNLESS_ACTAS_VAULT_URL;
    delete process.env.TURNLESS_ACTAS_VAULT_TOKEN;
    fail('Turnless ActAs vault access is unavailable for this seat.');
  }
  const apiUrl = brokerEndpoint(brokerUrl);
  cachedConnection = { apiUrl, token, transport: 'broker' };
  // Secrets-run and signing helpers spawn child tools after fetching values.
  // Keep the broker capability in this module's memory, not in their env.
  delete process.env.TURNLESS_ACTAS_VAULT_URL;
  delete process.env.TURNLESS_ACTAS_VAULT_TOKEN;
  return cachedConnection;
}

export function canonicalPath({ project, environment, folder = '/', key }) {
  const parts = [project, environment, ...folder.split('/').filter(Boolean), key];
  if (!parts.every(p => typeof p === 'string' && /^[A-Za-z0-9_.-]+$/.test(p))) fail('Invalid ActAs vault path.');
  return '/' + parts.join('/');
}

async function call(conn, operation, payload = {}, fetcher = fetch) {
  if (conn?.transport !== 'broker') fail('Turnless ActAs vault access is unavailable for this seat.');
  const endpoint = brokerEndpoint(conn?.apiUrl);
  if (typeof conn?.token !== 'string' || !/^[A-Za-z0-9._-]{40,512}$/.test(conn.token))
    fail('Turnless ActAs vault access is unavailable for this seat.');
  let response;
  try {
    response = await fetcher(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Authorization: 'Bearer ' + conn.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operation, ...payload }),
    });
  } catch { fail('Turnless ActAs vault could not be reached. No values displayed.'); }
  let body;
  try { body = await response.json(); } catch { fail('Turnless ActAs vault returned an unreadable response. No values displayed.'); }
  if (!response.ok) {
    const message = typeof body?.error === 'string' && body.error.length <= 300
      ? body.error : `Turnless ActAs vault returned HTTP ${response.status}.`;
    fail(message);
  }
  if (!body || typeof body !== 'object' || !Object.hasOwn(body, 'result'))
    fail('Turnless ActAs vault returned an unexpected response. No values displayed.');
  return body.result;
}

export async function readSecret(path, { conn, fetcher = fetch } = {}) {
  conn ??= await connection();
  const result = await call(conn, 'read', { path }, fetcher);
  if (!result || typeof result.value !== 'string') fail('Turnless ActAs vault returned an unexpected value.');
  return result.value;
}

export async function revealLogin(path, { field, conn, fetcher = fetch } = {}) {
  conn ??= await connection();
  const result = await call(conn, 'read', { path, action: 'reveal', ...(field === undefined ? {} : { field }) }, fetcher);
  if (!result || typeof result.value !== 'string') fail('Turnless ActAs vault returned an unexpected login value.');
  if (field !== undefined) {
    if (result.field !== field) fail('Turnless ActAs vault returned an unexpected login field.');
    return { value: result.value, field };
  }
  if (!result.item || typeof result.item !== 'object' || Array.isArray(result.item))
    fail('Turnless ActAs vault returned an unexpected login item.');
  return { value: result.value, item: result.item };
}

export async function totpCode(path, { conn, fetcher = fetch } = {}) {
  conn ??= await connection();
  const result = await call(conn, 'read', { path, action: 'totp:code' }, fetcher);
  if (!result || typeof result.code !== 'string' || !/^\d{6}$/.test(result.code) ||
      !Number.isInteger(result.secondsRemaining) || result.secondsRemaining < 1 || result.secondsRemaining > 30)
    fail('Turnless ActAs vault returned an unexpected authenticator code.');
  return { code: result.code, secondsRemaining: result.secondsRemaining };
}

export async function listPaths(prefix, { conn, fetcher = fetch } = {}) {
  conn ??= await connection();
  const result = await call(conn, 'list', { prefix }, fetcher);
  if (!result || !Array.isArray(result.paths) || result.paths.some(path => typeof path !== 'string'))
    fail('Turnless ActAs vault returned an unexpected listing.');
  return result.paths;
}

export async function writeSecret(path, value, { conn, fetcher = fetch } = {}) {
  conn ??= await connection();
  await call(conn, 'write', { path, value }, fetcher);
}

export async function deleteSecret(path, { conn, fetcher = fetch } = {}) {
  conn ??= await connection();
  await call(conn, 'delete', { path }, fetcher);
}

export async function moveItem(from, to, { conn, fetcher = fetch } = {}) {
  conn ??= await connection();
  await call(conn, 'move', { from, to }, fetcher);
}

export async function writeLogin(path, value, { merge = false, conn, fetcher = fetch } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('ActAs login value must be an object.');
  if (merge !== true && merge !== false) fail('ActAs login merge must be a boolean.');
  conn ??= await connection();
  await call(conn, 'write', { path, kind: 'login', value, ...(merge ? { merge: true } : {}) }, fetcher);
}

export async function writeCard(path, value, { conn, fetcher = fetch } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('ActAs card value must be an object.');
  conn ??= await connection();
  await call(conn, 'write', { path, kind: 'card', value }, fetcher);
}
