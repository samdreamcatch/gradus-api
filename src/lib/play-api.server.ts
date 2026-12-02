/**
 * Google Play Developer API (Android PRD §6.8 D "Reading Google"): the only
 * source of a Play subscription's state (`purchases.subscriptionsv2.get`),
 * plus the writes the rules need: acknowledge an accepted purchase, revoke
 * a refused one with a full refund, stop renewal on account deletion, and
 * the Voided Purchases backstop. Optional: without the key the server still
 * records nothing wrong, it just cannot read Google (every door answers
 * `unavailable`), so a purchase is retried by the app and the job.
 *
 * Secret (Lovable Cloud): `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`, the JSON key of
 * a service account invited to the Play Console with "View financial data"
 * and "Manage orders and subscriptions".
 */
import {
  serviceAccountAccessToken,
  serviceAccountFromJson,
  type GoogleFetch,
  type ServiceAccount,
} from "./google-oauth.server";
import { playPackageName } from "./play-products";
import type { GoogleSubscriptionJson } from "./play-state";

const SCOPE = "https://www.googleapis.com/auth/androidpublisher";
const BASE = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications";
const TIMEOUT_MS = 8_000;

export interface PlayApiConfig {
  account: ServiceAccount;
  packageName: string;
}

export function playApiConfig(env: NodeJS.ProcessEnv = process.env): PlayApiConfig | null {
  const account = serviceAccountFromJson(env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON);
  if (!account) return null;
  return { account, packageName: playPackageName(env) };
}

/** Google answered, but not 2xx. `status` 404 or 410 means the token is unknown or gone. */
export class PlayApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Play Developer API ${status}`);
  }
  get notFound(): boolean {
    return this.status === 404 || this.status === 410 || this.status === 400;
  }
}

export type CancellationType = "USER_REQUESTED_STOP_RENEWALS" | "DEVELOPER_REQUESTED_STOP_PAYMENTS";

export interface VoidedPurchase {
  purchaseToken: string;
  orderId: string;
  purchaseTimeMillis: number | null;
  voidedTimeMillis: number | null;
  voidedSource: number | null;
  voidedReason: number | null;
}

export interface PlayApi {
  getSubscription(token: string): Promise<GoogleSubscriptionJson>;
  acknowledge(productId: string, token: string, developerPayload: string): Promise<void>;
  revokeWithFullRefund(token: string): Promise<void>;
  cancel(token: string, type: CancellationType): Promise<void>;
  listVoidedSubscriptions(startTimeMs: number, endTimeMs: number): Promise<VoidedPurchase[]>;
}

export function createPlayApi(config: PlayApiConfig, fetchImpl: GoogleFetch = fetch): PlayApi {
  const app = `${BASE}/${encodeURIComponent(config.packageName)}`;
  async function call(method: "GET" | "POST", url: string, body?: unknown): Promise<unknown> {
    const token = await serviceAccountAccessToken(config.account, SCOPE, fetchImpl);
    const response = await fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new PlayApiError(response.status, await response.text());
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  }
  const tok = (t: string) => encodeURIComponent(t);
  return {
    getSubscription: (token) =>
      call(
        "GET",
        `${app}/purchases/subscriptionsv2/tokens/${tok(token)}`,
      ) as Promise<GoogleSubscriptionJson>,
    acknowledge: async (productId, token, developerPayload) => {
      await call(
        "POST",
        `${app}/purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${tok(token)}:acknowledge`,
        { developerPayload },
      );
    },
    revokeWithFullRefund: async (token) => {
      await call("POST", `${app}/purchases/subscriptionsv2/tokens/${tok(token)}:revoke`, {
        revocationContext: { fullRefund: {} },
      });
    },
    cancel: async (token, type) => {
      await call("POST", `${app}/purchases/subscriptionsv2/tokens/${tok(token)}:cancel`, {
        cancellationContext: { developerInitiatedCancellation: { cancellationType: type } },
      });
    },
    listVoidedSubscriptions: async (startTimeMs, endTimeMs) => {
      const out: VoidedPurchase[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const params = new URLSearchParams({
          startTime: String(startTimeMs),
          endTime: String(endTimeMs),
          type: "1",
          maxResults: "1000",
        });
        if (pageToken) params.set("token", pageToken);
        const json = (await call("GET", `${app}/purchases/voidedpurchases?${params}`)) as {
          voidedPurchases?: {
            purchaseToken?: string;
            orderId?: string;
            purchaseTimeMillis?: string;
            voidedTimeMillis?: string;
            voidedSource?: number;
            voidedReason?: number;
          }[];
          tokenPagination?: { nextPageToken?: string };
        };
        for (const v of json.voidedPurchases ?? []) {
          if (!v.purchaseToken || !v.orderId) continue;
          out.push({
            purchaseToken: v.purchaseToken,
            orderId: v.orderId,
            purchaseTimeMillis: v.purchaseTimeMillis ? Number(v.purchaseTimeMillis) : null,
            voidedTimeMillis: v.voidedTimeMillis ? Number(v.voidedTimeMillis) : null,
            voidedSource: v.voidedSource ?? null,
            voidedReason: v.voidedReason ?? null,
          });
        }
        pageToken = json.tokenPagination?.nextPageToken;
        if (!pageToken) break;
      }
      return out;
    },
  };
}
