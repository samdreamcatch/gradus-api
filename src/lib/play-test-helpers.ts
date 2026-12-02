/** Test-only: a fake Play Developer API and `subscriptionsv2` payload builders. */
import type { CancellationType, PlayApi, VoidedPurchase } from "./play-api.server";
import { PlayApiError } from "./play-api.server";
import type { GoogleSubscriptionJson } from "./play-state";
import { COACH_USER, DAY, NOW, type Row } from "./app-store-test-helpers";

export const PLAY_PRO = "training.gradus.app.coachpro";
export const PLAY_COACH = "training.gradus.app.coach";
export const PLAY_TEAM = "training.gradus.app.team";

/** A `subscriptionsv2.get` answer: Coach Pro monthly, active, bought a day ago, naming the coach. */
export function googleSub(
  over: Partial<GoogleSubscriptionJson> & Row = {},
): GoogleSubscriptionJson {
  const {
    productId = PLAY_PRO,
    expiryTime = new Date(NOW.getTime() + 29 * DAY).toISOString(),
    autoRenewEnabled = true,
    basePlanId = "monthly",
    offerId,
    accountId = COACH_USER,
    ...rest
  } = over as Row;
  return {
    subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
    startTime: new Date(NOW.getTime() - DAY).toISOString(),
    regionCode: "US",
    acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
    latestOrderId: "GPA.0000-0000-0000-00001",
    lineItems: [
      {
        productId,
        expiryTime,
        autoRenewingPlan: { autoRenewEnabled },
        offerDetails: { basePlanId, ...(offerId ? { offerId } : {}) },
      },
    ],
    ...(accountId
      ? { externalAccountIdentifiers: { obfuscatedExternalAccountId: accountId } }
      : {}),
    ...rest,
  };
}

export interface FakePlayApi extends PlayApi {
  /** Token → what Google answers; a `PlayApiError` value is thrown. */
  subs: Map<string, GoogleSubscriptionJson | PlayApiError>;
  calls: { op: string; token: string; args?: unknown }[];
  acknowledged: string[];
  revoked: string[];
  canceled: { token: string; type: CancellationType }[];
  voided: VoidedPurchase[];
  /** Makes the named operation throw. */
  failing: Set<string>;
}

export function fakePlayApi(
  seed: Record<string, GoogleSubscriptionJson | PlayApiError> = {},
): FakePlayApi {
  const api: FakePlayApi = {
    subs: new Map(Object.entries(seed)),
    calls: [],
    acknowledged: [],
    revoked: [],
    canceled: [],
    voided: [],
    failing: new Set(),
    async getSubscription(token) {
      api.calls.push({ op: "get", token });
      if (api.failing.has("get")) throw new Error("google down");
      const sub = api.subs.get(token);
      if (!sub) throw new PlayApiError(404, "not found");
      if (sub instanceof PlayApiError) throw sub;
      return JSON.parse(JSON.stringify(sub));
    },
    async acknowledge(productId, token, payload) {
      api.calls.push({ op: "acknowledge", token, args: { productId, payload } });
      if (api.failing.has("acknowledge")) throw new Error("google down");
      api.acknowledged.push(token);
      const sub = api.subs.get(token);
      if (sub && !(sub instanceof PlayApiError)) {
        sub.acknowledgementState = "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED";
      }
    },
    async revokeWithFullRefund(token) {
      api.calls.push({ op: "revoke", token });
      if (api.failing.has("revoke")) throw new Error("google down");
      api.revoked.push(token);
      const sub = api.subs.get(token);
      if (sub && !(sub instanceof PlayApiError))
        sub.subscriptionState = "SUBSCRIPTION_STATE_EXPIRED";
    },
    async cancel(token, type) {
      api.calls.push({ op: "cancel", token, args: type });
      if (api.failing.has("cancel")) throw new Error("google down");
      api.canceled.push({ token, type });
    },
    async listVoidedSubscriptions() {
      api.calls.push({ op: "voided", token: "" });
      if (api.failing.has("voided")) throw new Error("google down");
      return api.voided;
    },
  };
  return api;
}

/** A Pub/Sub push body for a DeveloperNotification. */
export function pushBody(notification: Row, messageId: string = crypto.randomUUID()): string {
  return JSON.stringify({
    message: {
      data: Buffer.from(JSON.stringify(notification)).toString("base64"),
      messageId,
      publishTime: NOW.toISOString(),
    },
    subscription: "projects/gradus/subscriptions/rtdn-push",
  });
}

export function subscriptionNotification(token: string, type: number, over: Row = {}): Row {
  return {
    version: "1.0",
    packageName: "training.gradus.app",
    eventTimeMillis: String(NOW.getTime()),
    subscriptionNotification: { version: "1.0", notificationType: type, purchaseToken: token },
    ...over,
  };
}
