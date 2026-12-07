/**
 * Google Play real-time developer notifications (Android PRD §6.8 D
 * "Notifications in"). Google publishes each RTDN to a Cloud Pub/Sub topic;
 * a push subscription posts it to `POST /api/public/webhooks/google-play`
 * with an OIDC token, which this module verifies before reading anything:
 * Google's signature, `iss`, `aud` (`PLAY_RTDN_AUDIENCE`), `email`
 * (`PLAY_RTDN_PUSH_SA_EMAIL`) and `email_verified`. Anything else is 401.
 *
 * A subscription notification carries only the purchase token; every type
 * leads to the same action (read Google, record, project, acknowledge if
 * owed), so a type Google adds later is handled too. Recording is
 * idempotent, so a redelivery needs no receipt; a thrown error answers 500
 * and Pub/Sub retries with backoff.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";
import type { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Json } from "@/integrations/supabase/types";
import { playPackageName } from "./play-products";
import {
  recordPlayToken,
  type PlayDeps,
  type RecordTokenResult,
} from "./play-subscriptions.server";

type Admin = typeof supabaseAdmin;

export const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

export type PlayNotificationDeps = PlayDeps & {
  /** Google's public keys; a local key set in tests. */
  oidcKeys?: JWTVerifyGetKey;
};

let remoteKeys: JWTVerifyGetKey | null = null;
function googleKeys(): JWTVerifyGetKey {
  remoteKeys ??= createRemoteJWKSet(new URL(GOOGLE_CERTS_URL));
  return remoteKeys;
}

/** The notification types Google documents (RTDN reference), for the audit row's name. */
export const SUBSCRIPTION_NOTIFICATION_TYPES: Readonly<Record<number, string>> = {
  1: "RECOVERED",
  2: "RENEWED",
  3: "CANCELED",
  4: "PURCHASED",
  5: "ON_HOLD",
  6: "IN_GRACE_PERIOD",
  7: "RESTARTED",
  8: "PRICE_CHANGE_CONFIRMED",
  9: "DEFERRED",
  10: "PAUSED",
  11: "PAUSE_SCHEDULE_CHANGED",
  12: "REVOKED",
  13: "EXPIRED",
  17: "ITEMS_CHANGED",
  18: "CANCELLATION_SCHEDULED",
  19: "PRICE_CHANGE_UPDATED",
  20: "PENDING_PURCHASE_CANCELED",
  21: "PLAN_TRANSITION_UPDATED",
  22: "PRICE_STEP_UP_CONSENT_UPDATED",
};

const pushSchema = z.object({
  message: z.object({
    data: z.string().min(1),
    messageId: z.string().optional(),
    message_id: z.string().optional(),
    publishTime: z.string().optional(),
    attributes: z.record(z.string()).optional(),
  }),
  subscription: z.string().optional(),
});

const developerNotificationSchema = z.object({
  version: z.string().optional(),
  packageName: z.string(),
  eventTimeMillis: z.union([z.string(), z.number()]),
  subscriptionNotification: z
    .object({
      version: z.string().optional(),
      notificationType: z.number(),
      purchaseToken: z.string().min(1),
      subscriptionId: z.string().optional(),
    })
    .optional(),
  voidedPurchaseNotification: z
    .object({
      purchaseToken: z.string().min(1),
      orderId: z.string().optional(),
      productType: z.number().optional(),
      refundType: z.number().optional(),
    })
    .optional(),
  oneTimeProductNotification: z.object({}).passthrough().optional(),
  pendingRefundReviewNotification: z
    .object({
      version: z.string().optional(),
      pendingRefundToken: z.string().optional(),
      orderId: z.string().optional(),
      refundReason: z.number().optional(),
      obfuscatedAccountId: z.string().optional(),
      obfuscatedProfileId: z.string().optional(),
    })
    .optional(),
  testNotification: z.object({ version: z.string().optional() }).optional(),
});

export type DeveloperNotification = z.infer<typeof developerNotificationSchema>;

export class PlayOidcError extends Error {
  constructor(readonly reason: string) {
    super(`Pub/Sub push refused: ${reason}`);
  }
}

/**
 * Verify the push subscription's OIDC token. Throws `PlayOidcError` for
 * anything short of Google's signature on a token for us, from our push
 * service account.
 */
export async function verifyPushToken(
  authorization: string | null,
  env: NodeJS.ProcessEnv,
  keys: JWTVerifyGetKey,
  now: Date = new Date(),
): Promise<{ email: string }> {
  const audience = env.PLAY_RTDN_AUDIENCE?.trim();
  const expectedEmail = env.PLAY_RTDN_PUSH_SA_EMAIL?.trim().toLowerCase();
  if (!audience || !expectedEmail) throw new PlayOidcError("not configured");
  const match = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
  if (!match) throw new PlayOidcError("no bearer token");
  let payload;
  try {
    ({ payload } = await jwtVerify(match[1], keys, {
      issuer: GOOGLE_ISSUERS,
      audience,
      currentDate: now,
    }));
  } catch (err) {
    throw new PlayOidcError((err as Error).message);
  }
  const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
  if (email !== expectedEmail) throw new PlayOidcError("wrong email");
  if (payload.email_verified !== true) throw new PlayOidcError("email not verified");
  return { email };
}

/** Decode `message.data` (base64 JSON) into a DeveloperNotification, or null when it is not one. */
export function decodeNotification(data: string): DeveloperNotification | null {
  try {
    const json = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
    const parsed = developerNotificationSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Handle one Pub/Sub push. 401 for a bad token, 400 for a body that is not a
 * push, 200 for everything handled or deliberately ignored; a thrown error
 * (Google down, database busy) reaches the route, which answers 500.
 */
export async function handlePlayNotification(
  admin: Admin,
  request: Request,
  deps: PlayNotificationDeps = {},
): Promise<Response> {
  const env = deps.env ?? process.env;
  try {
    await verifyPushToken(
      request.headers.get("authorization"),
      env,
      deps.oidcKeys ?? googleKeys(),
      deps.now,
    );
  } catch (err) {
    console.error("[play] notification refused", (err as PlayOidcError).reason ?? err);
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  const push = pushSchema.safeParse(body);
  if (!push.success) return Response.json({ error: "invalid_body" }, { status: 400 });
  const messageId =
    push.data.message.messageId ?? push.data.message.message_id ?? crypto.randomUUID();
  const notification = decodeNotification(push.data.message.data);
  if (!notification) {
    console.error("[play] notification payload not understood");
    return Response.json({ ok: true, ignored: "payload" });
  }
  if (notification.packageName !== playPackageName(env)) {
    return Response.json({ ok: true, ignored: "package" });
  }
  const eventAt = new Date(Number(notification.eventTimeMillis));
  const outcome = await applyNotification(admin, notification, eventAt, deps);
  await audit(admin, messageId, notification, eventAt, outcome);
  return Response.json({ ok: true, ...outcome.response });
}

interface Applied {
  response: Record<string, unknown>;
  eventType: string;
  userId: string | null;
}

async function applyNotification(
  admin: Admin,
  n: DeveloperNotification,
  eventAt: Date,
  deps: PlayDeps,
): Promise<Applied> {
  if (n.testNotification) {
    console.log("[play] test notification received");
    return { response: { test: true }, eventType: "google_play.test", userId: null };
  }
  if (n.subscriptionNotification) {
    const type = n.subscriptionNotification.notificationType;
    const name = SUBSCRIPTION_NOTIFICATION_TYPES[type] ?? `TYPE_${type}`;
    const recorded = await recordPlayToken(
      admin,
      {
        purchaseToken: n.subscriptionNotification.purchaseToken,
        reporter: null,
        eventAt,
        voided: type === 12,
      },
      deps,
    );
    return {
      response: { outcome: recorded.outcome },
      eventType: `google_play.subscription.${name.toLowerCase()}`,
      userId: recorded.owner,
    };
  }
  if (n.voidedPurchaseNotification) {
    const v = n.voidedPurchaseNotification;
    let recorded: RecordTokenResult | null = null;
    // productType 1 is a subscription; one-time products are not sold here.
    if (v.productType === undefined || v.productType === 1) {
      recorded = await recordPlayToken(
        admin,
        { purchaseToken: v.purchaseToken, reporter: null, eventAt, voided: true },
        deps,
      );
    }
    return {
      response: { outcome: recorded?.outcome ?? "ignored" },
      eventType: "google_play.voided_purchase",
      userId: recorded?.owner ?? null,
    };
  }
  if (n.pendingRefundReviewNotification) {
    // A chargeback Google lets us comment on within 24 hours: logged for
    // Admin → Billing and not answered in 1.0 (§12 N106).
    console.error("[play] pending refund review", n.pendingRefundReviewNotification.orderId);
    return {
      response: { logged: "pending_refund_review" },
      eventType: "google_play.pending_refund_review",
      userId: null,
    };
  }
  return { response: { ignored: "type" }, eventType: "google_play.other", userId: null };
}

/** One `billing_events` row per message, as the Stripe and App Store webhooks keep. Never fails the webhook. */
async function audit(
  admin: Admin,
  messageId: string,
  n: DeveloperNotification,
  eventAt: Date,
  applied: Applied,
): Promise<void> {
  const { error } = await admin.from("billing_events").insert({
    user_id: applied.userId,
    stripe_event_id: `google_play_${messageId}`,
    event_type: applied.eventType,
    amount_cents: null,
    currency: null,
    period_start: null,
    period_end: null,
    environment: "live",
    payload: {
      provider: "google_play",
      event_time: eventAt.toISOString(),
      subscription: n.subscriptionNotification
        ? {
            notification_type: n.subscriptionNotification.notificationType,
            subscription_id: n.subscriptionNotification.subscriptionId ?? null,
          }
        : null,
      voided: n.voidedPurchaseNotification
        ? {
            order_id: n.voidedPurchaseNotification.orderId ?? null,
            product_type: n.voidedPurchaseNotification.productType ?? null,
            refund_type: n.voidedPurchaseNotification.refundType ?? null,
          }
        : null,
      pending_refund_review: n.pendingRefundReviewNotification
        ? {
            order_id: n.pendingRefundReviewNotification.orderId ?? null,
            refund_reason: n.pendingRefundReviewNotification.refundReason ?? null,
            obfuscated_account_id: n.pendingRefundReviewNotification.obfuscatedAccountId ?? null,
          }
        : null,
      outcome: applied.response,
    } as unknown as NonNullable<Json>,
  });
  if (error && (error as { code?: string }).code !== "23505") {
    console.error("[play] billing_events insert failed", error);
  }
}
