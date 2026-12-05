// Shared filename restrictions for computer and browser uploads and remote job packing.
export const SECRET_FILE = /(^|\/)(\.env[^/]*|[^/]*\.local\.[^/]*|[^/]*\.pem|[^/]*\.key|[^/]*\.p12|[^/]*\.pfx|[^/]*\.keystore|[^/]*\.jks|[^/]*credential[^/]*\.(json|md|txt)|[^/]*recovery[^/]*code[^/]*|id_rsa[^/]*|id_ed25519[^/]*|\.npmrc|\.netrc|\.?credentials(\.json)?|auth\.json|\.claude\.json|client_secret[^/]*\.json|secrets?\.(json|ya?ml|toml|env)|\.git-credentials)$|(^|\/)secrets\/[^/]+\.bin$/i;
// Packing source code should not silently drop identifiers such as recoveryCodec.ts.
export const REMOTE_SECRET_FILE = new RegExp(SECRET_FILE.source
  .replace("[^/]*recovery[^/]*code[^/]*", "[^/]*recovery[^/]*code[^/]*\\.(txt|md|pdf|csv|json)")
  .replace("[^/]*\\.local\\.[^/]*", "[^/]*\\.local\\.(json|ya?ml|toml|env|ini)"), "i");
