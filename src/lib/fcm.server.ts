/**
 * FCM HTTP v1 sender (Android PRD §6.6, Appendix A S-3): the Android twin of
 * `apns.server.ts`. Messages are **data-only**, so the app owns channels and
 * rendering; `android.priority` is `high` for user-visible notifications and
 * `normal` for silent pokes. Requests never throw: every outcome is returned
 * as a value so callers can prune dead tokens and log the rest (PRD §4.1
 * rule 7, push is best-effort).
 *
 * Auth is an OAuth2 access token for the Firebase service account (RS256 JWT
 * signed with WebCrypto, cached until expiry; `google-oauth.server.ts`, the
 * same signing code as the Play Developer API client).
 *
 * Secrets (Lovable Cloud): `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL`,
 * `FCM_PRIVATE_KEY` (the service account's PEM, `\n` escaped or real newlines).
 */
import {
  serviceAccountAccessToken,
  type GoogleFetch,
  type ServiceAccount,
} from "./google-oauth.server";

export type FcmConfig = {
  projectId: string;
  account: ServiceAccount;
};

export type FcmPriority = "high" | "normal";

export type FcmRequest = {
  /** The FCM registration token (`device_tokens.token`, platform `android`). */
  token: string;
  /** Data payload; FCM takes strings only. */
  data: Record<string, string>;
  priority: FcmPriority;
  /** How long FCM keeps trying while the phone is offline; 0 = now or never. */
  ttlSeconds?: number;
  /** Newer messages with the same key replace older undelivered ones (at most 4 keys per app). */
  collapseKey?: string;
};

export type FcmOutcome =
  | { ok: true; name: string | null }
  | {
      ok: false;
      status: number;
      reason: string;
      /** True when FCM says this token will never work again — delete it. */
      dead: boolean;
    };

export type FcmDeps = {
  fetch: GoogleFetch;
  timeoutMs: number;
};

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const DEFAULT_TIMEOUT_MS = 10_000;

export function fcmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): FcmConfig | null {
  const projectId = env.FCM_PROJECT_ID?.trim();
  const clientEmail = env.FCM_CLIENT_EMAIL?.trim();
  const privateKeyPem = env.FCM_PRIVATE_KEY;
  if (!projectId || !clientEmail || !privateKeyPem) return null;
  return { projectId, account: { clientEmail, privateKeyPem } };
}

export function fcmSendUrl(projectId: string): string {
  return `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
}

/** The FCM v1 message for a request: data-only, with Android delivery options. */
export function fcmMessage(req: FcmRequest): Record<string, unknown> {
  const android: Record<string, unknown> = { priority: req.priority };
  if (req.ttlSeconds !== undefined) android.ttl = `${Math.max(0, Math.floor(req.ttlSeconds))}s`;
  if (req.collapseKey) android.collapse_key = req.collapseKey;
  return { message: { token: req.token, data: req.data, android } };
}

/**
 * Whether an FCM error means the token is gone for good: `UNREGISTERED`
 * (404), or `INVALID_ARGUMENT` about the registration token (a token for
 * another project, or malformed). Anything else (`UNAVAILABLE`, `INTERNAL`,
 * `QUOTA_EXCEEDED`, `SENDER_ID_MISMATCH` from a wrong project id) is ours or
 * transient, and deleting tokens on it would empty `device_tokens` on one
 * bad deploy.
 */
export function isDeadToken(status: number, body: FcmErrorBody | null): boolean {
  const code = body?.error?.details?.find((d) => d.errorCode)?.errorCode ?? body?.error?.status;
  if (status === 404 && (code === "UNREGISTERED" || code === "NOT_FOUND")) return true;
  if (status === 400 && code === "INVALID_ARGUMENT") {
    return /token/i.test(body?.error?.message ?? "");
  }
  return false;
}

export type FcmErrorBody = {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: { "@type"?: string; errorCode?: string }[];
  };
};

export async function sendFcmRequest(
  config: FcmConfig,
  req: FcmRequest,
  deps: Partial<FcmDeps> = {},
): Promise<FcmOutcome> {
  const fetchImpl = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let accessToken: string;
  try {
    accessToken = await serviceAccountAccessToken(config.account, SCOPE, fetchImpl);
  } catch (err) {
    return {
      ok: false,
      status: 0,
      reason: `ProviderKeyError: ${err instanceof Error ? err.message : String(err)}`,
      dead: false,
    };
  }
  let response: Response;
  try {
    response = await fetchImpl(fcmSendUrl(config.projectId), {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(fcmMessage(req)),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return {
      ok: false,
      status: 0,
      reason: `NetworkError: ${err instanceof Error ? err.message : String(err)}`,
      dead: false,
    };
  }
  if (response.ok) {
    let name: string | null = null;
    try {
      name = ((await response.json()) as { name?: string }).name ?? null;
    } catch {
      name = null;
    }
    return { ok: true, name };
  }
  let body: FcmErrorBody | null = null;
  try {
    body = (await response.json()) as FcmErrorBody;
  } catch {
    body = null;
  }
  const reason =
    body?.error?.details?.find((d) => d.errorCode)?.errorCode ??
    body?.error?.status ??
    `HTTP ${response.status}`;
  return { ok: false, status: response.status, reason, dead: isDeadToken(response.status, body) };
}
