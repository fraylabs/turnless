import * as AppleAuthentication from "expo-apple-authentication";
import * as AuthSession from "expo-auth-session";
import * as Crypto from "expo-crypto";
import * as WebBrowser from "expo-web-browser";

WebBrowser.maybeCompleteAuthSession();

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

// Apple's sheet takes SHA-256 hex of a nonce and puts that hash in the token. We keep the raw
// nonce and send it to the accounts service, which hashes it and compares with the token's claim.
export type ProviderCredential = {
  readonly idToken: string;
  readonly rawNonce: string;
  // Apple only. The accounts service exchanges it for a refresh token it can revoke at delete.
  readonly authorizationCode?: string;
};

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((n) => n.toString(16).padStart(2, "0")).join("");
}

// Google's SDK can't set a nonce, so this is a plain OpenID request with the nonce in the URL.
// Google gives an iOS client a code only (it refuses a request for the token itself), so the phone
// trades the code for the ID token, which carries the nonce the accounts service checks.
function googleAuthRequestConfig(
  iosClientId: string,
  rawNonce: string,
): AuthSession.AuthRequestConfig {
  // Google's iOS client redirects to its reversed client ID scheme.
  const scheme = `com.googleusercontent.apps.${iosClientId.replace(/\.apps\.googleusercontent\.com$/, "")}`;
  return {
    clientId: iosClientId,
    redirectUri: `${scheme}:/oauthredirect`,
    responseType: AuthSession.ResponseType.Code,
    scopes: ["openid", "email"],
    extraParams: { nonce: rawNonce },
    usePKCE: true,
  };
}

// Returns null when Google isn't configured or the person cancels.
export async function googleCredential(
  iosClientId: string | undefined,
): Promise<ProviderCredential | null> {
  if (!iosClientId) return null;
  const rawNonce = toHex(Crypto.getRandomBytes(32));
  const config = googleAuthRequestConfig(iosClientId, rawNonce);
  const request = new AuthSession.AuthRequest(config);
  const result = await request.promptAsync({ authorizationEndpoint: GOOGLE_AUTH_URL });
  if (result.type !== "success") return null;
  const code = result.params.code;
  if (!code || !request.codeVerifier) throw new Error("Google returned no code.");
  const token = await AuthSession.exchangeCodeAsync(
    {
      clientId: iosClientId,
      code,
      redirectUri: config.redirectUri,
      extraParams: { code_verifier: request.codeVerifier },
    },
    { tokenEndpoint: GOOGLE_TOKEN_URL },
  );
  if (!token.idToken) throw new Error("Google returned no identity token.");
  return { idToken: token.idToken, rawNonce };
}

// Returns null when the person dismisses the sheet, so the screen can stay quiet.
export async function appleCredential(): Promise<ProviderCredential | null> {
  const rawNonce = toHex(Crypto.getRandomBytes(32));
  const hashedNonce = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, rawNonce);
  try {
    const credential = await AppleAuthentication.signInAsync({
      requestedScopes: [AppleAuthentication.AppleAuthenticationScope.EMAIL],
      nonce: hashedNonce,
    });
    if (!credential.identityToken) throw new Error("Apple returned no identity token.");
    return {
      idToken: credential.identityToken,
      rawNonce,
      authorizationCode: credential.authorizationCode ?? undefined,
    };
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_REQUEST_CANCELED") return null;
    throw error;
  }
}
