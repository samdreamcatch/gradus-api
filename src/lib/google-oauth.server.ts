/**
 * OAuth2 access tokens for a Google service account (RS256 JWT bearer grant),
 * signed with WebCrypto through jose so it runs in the Worker. Shared by the
 * Play Developer API client (`play-api.server.ts`) and the FCM sender, each
 * with its own key and scope. Tokens are cached per key and scope until a
 * minute before they expire.
 */
import { SignJWT, importPKCS8 } from "jose";

export interface ServiceAccount {
  clientEmail: string;
  privateKeyPem: string;
}

export type GoogleFetch = (url: string, init: RequestInit) => Promise<Response>;

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TIMEOUT_MS = 8_000;
const EARLY_MS = 60_000;

type Cached = { token: string; expiresAt: number };
const cache = new Map<string, Promise<Cached>>();

/** The private key as the service-account JSON carries it (`\n` escaped) or as real PEM. */
export const normalizePem = (pem: string): string => pem.replace(/\\n/g, "\n").trim();

/** Parse a service-account JSON secret; null when it is missing or not one. */
export function serviceAccountFromJson(json: string | undefined): ServiceAccount | null {
  if (!json?.trim()) return null;
  try {
    const parsed = JSON.parse(json) as { client_email?: string; private_key?: string };
    if (!parsed.client_email || !parsed.private_key) return null;
    return { clientEmail: parsed.client_email, privateKeyPem: parsed.private_key };
  } catch {
    return null;
  }
}

export async function signServiceAccountJwt(
  account: ServiceAccount,
  claims: { scope?: string; aud: string; extra?: Record<string, unknown> },
  now: Date = new Date(),
): Promise<string> {
  const key = await importPKCS8(normalizePem(account.privateKeyPem), "RS256");
  const issuedAt = Math.floor(now.getTime() / 1000);
  return new SignJWT({ ...(claims.scope ? { scope: claims.scope } : {}), ...(claims.extra ?? {}) })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(account.clientEmail)
    .setSubject(account.clientEmail)
    .setAudience(claims.aud)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 3600)
    .sign(key);
}

/** An access token for `scope`, from the cache when one is still good. Throws when Google refuses. */
export async function serviceAccountAccessToken(
  account: ServiceAccount,
  scope: string,
  fetchImpl: GoogleFetch = fetch,
  now: () => number = Date.now,
): Promise<string> {
  const key = `${account.clientEmail}\u0000${scope}`;
  const cached = cache.get(key);
  if (cached) {
    const value = await cached.catch(() => null);
    if (value && value.expiresAt - EARLY_MS > now()) return value.token;
    cache.delete(key);
  }
  const pending = (async (): Promise<Cached> => {
    const assertion = await signServiceAccountJwt(
      account,
      { scope, aud: TOKEN_URL },
      new Date(now()),
    );
    const body = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    });
    const response = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Google OAuth ${response.status}`);
    const json = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) throw new Error("Google OAuth answered without a token");
    return { token: json.access_token, expiresAt: now() + (json.expires_in ?? 3600) * 1000 };
  })();
  cache.set(key, pending);
  try {
    return (await pending).token;
  } catch (err) {
    cache.delete(key);
    throw err;
  }
}

/** Test-only: forget cached tokens. */
export function clearServiceAccountTokenCache(): void {
  cache.clear();
}
