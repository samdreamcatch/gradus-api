/**
 * App Store Server API: what Apple says a subscription's state is right now
 * (PRD §6.8 B 7). Used to settle refunds and to follow up on plans whose paid
 * time ran out without news. Optional: without the key everything else works
 * from notifications and the app's own reports.
 *
 * Secrets (Lovable Cloud): `APPLE_IAP_KEY_P8`, `APPLE_IAP_KEY_ID`,
 * `APPLE_IAP_ISSUER_ID`.
 */
import { SignJWT, importPKCS8 } from "jose";
import type { AppStoreEnvironment } from "./app-store-state";

const HOSTS: Record<AppStoreEnvironment, string> = {
  Production: "https://api.storekit.apple.com",
  Sandbox: "https://api.storekit-sandbox.apple.com",
};
const TIMEOUT_MS = 8_000;

export interface AppStoreApiConfig {
  keyId: string;
  issuerId: string;
  privateKeyPem: string;
  bundleId: string;
}

export function appStoreApiConfig(env: NodeJS.ProcessEnv = process.env): AppStoreApiConfig | null {
  const keyId = env.APPLE_IAP_KEY_ID?.trim();
  const issuerId = env.APPLE_IAP_ISSUER_ID?.trim();
  const privateKeyPem = env.APPLE_IAP_KEY_P8;
  if (!keyId || !issuerId || !privateKeyPem) return null;
  return {
    keyId,
    issuerId,
    privateKeyPem,
    bundleId: (env.APNS_BUNDLE_ID ?? "").trim() || "training.gradus.app",
  };
}

export interface LatestSigned {
  originalTransactionId: string;
  signedTransactionInfo: string | null;
  signedRenewalInfo: string | null;
}

export type AppStoreApiFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Get All Subscription Statuses. Throws when Apple does not answer 200. */
export async function latestSigned(
  config: AppStoreApiConfig,
  environment: AppStoreEnvironment,
  transactionId: string,
  fetchImpl: AppStoreApiFetch = fetch,
): Promise<LatestSigned[]> {
  const key = await importPKCS8(config.privateKeyPem.replace(/\\n/g, "\n"), "ES256");
  const token = await new SignJWT({ bid: config.bundleId })
    .setProtectedHeader({ alg: "ES256", kid: config.keyId, typ: "JWT" })
    .setIssuer(config.issuerId)
    .setIssuedAt()
    .setExpirationTime("10m")
    .setAudience("appstoreconnect-v1")
    .sign(key);
  const url = `${HOSTS[environment]}/inApps/v1/subscriptions/${encodeURIComponent(transactionId)}`;
  const response = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`App Store Server API ${response.status}`);
  const body = (await response.json()) as {
    data?: {
      lastTransactions?: {
        originalTransactionId?: string;
        signedTransactionInfo?: string;
        signedRenewalInfo?: string;
      }[];
    }[];
  };
  return (body.data ?? [])
    .flatMap((group) => group.lastTransactions ?? [])
    .filter((t) => typeof t.originalTransactionId === "string")
    .map((t) => ({
      originalTransactionId: t.originalTransactionId as string,
      signedTransactionInfo: t.signedTransactionInfo ?? null,
      signedRenewalInfo: t.signedRenewalInfo ?? null,
    }));
}
