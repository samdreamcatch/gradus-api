/**
 * Push notifications to users (PRD §6.6 "Triggers" and "Payload shape").
 *
 * `notifyUsers` resolves each user's iOS and Android device tokens, builds the
 * APNs payload or the FCM data message for each recipient (it names them in
 * `gradus.uid` / `uid`), sends every token in parallel, and deletes tokens
 * the services report as dead. It never throws and never blocks the calling action beyond the
 * `inBackground` contract in `background.ts` — a push failure never fails a
 * message send, a plan activation, or a webhook (PRD §4.1 rule 7).
 *
 * Recipient helpers live here too so every trigger resolves "the athlete's
 * household" the same way: the athlete's own login (self-managed or minor
 * with a username), the primary parent, and co-guardians only while the
 * primary parent's Team plan is active (mirrors `guardianAthleteAccess`).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import {
  apnsConfigFromEnv,
  sendApnsRequest,
  type ApnsConfig,
  type ApnsPushType,
  type ApnsRequest,
} from "./apns.server";
import { chunks, eachLimited } from "./db-batch";
import { fcmConfigFromEnv, sendFcmRequest, type FcmConfig, type FcmPriority } from "./fcm.server";
import { recordNotifications } from "./notifications.server";
import { teamPlanActive, teamPlanActiveFrom } from "./team.server";

type Admin = SupabaseClient<Database>;

export type PushMessage = {
  /** `gradus.type`, e.g. `message`, `plan_assigned`, `lesson_reminder`. */
  type: string;
  /** `gradus.route`, a path `RouteParser.route(fromPath:)` understands: `rooms/<id>`, `plans/<id>`, `coach/roster`, `settings/plan`, `recaps/<id>`. */
  route: string;
  title?: string;
  body?: string;
  /**
   * Stacks notifications in Notification Center (e.g. `room:<id>`); each one
   * still shows. The inbox doesn't group on it: every message is its own row.
   */
  threadId?: string;
  /**
   * `aps.category`: the notification category the apps register, which adds
   * its actions (PRD §6.6). `GRADUS_MESSAGE` carries a text Reply on iPhone
   * and Apple Watch (decision #54). Builds that don't know a category ignore it.
   */
  category?: string;
  /** Newer pushes with the same id replace older undelivered ones. */
  collapseId?: string;
  /** Background push: no alert, `content-available: 1`, low priority. The app refreshes silently. */
  silent?: boolean;
  /** How long APNs keeps trying while the phone is offline. Alerts default to a day; silent pushes to "once". */
  expiresInSeconds?: number;
  /** Inbox only: who caused it (the coach who assigned a plan, the sender). */
  actorUserId?: string;
  /** Inbox only: the athlete it is about, so the row goes when the athlete does. */
  athleteId?: string;
  /** `false` keeps an alert out of the in-app inbox. Silent pushes never go in. */
  inbox?: boolean;
};

/** Category for a message in a room: the apps add a text Reply action (decision #54). */
export const MESSAGE_CATEGORY = "GRADUS_MESSAGE";

/**
 * A message posted in a room (PRD §6.6 "New message in a room"): opens the
 * room, groups by room in Notification Center, and carries the Reply
 * category. Every trigger that posts a real message into a room builds its
 * push here, so none can leave the category out.
 */
export function roomMessagePush(roomId: string, title: string, body: string): PushMessage {
  return {
    type: "message",
    route: `rooms/${roomId}`,
    title,
    body,
    threadId: `room:${roomId}`,
    category: MESSAGE_CATEGORY,
  };
}

/** Rink phones are offline for hours at a time; an alert is still worth delivering the same day. */
export const DEFAULT_ALERT_EXPIRY_SECONDS = 24 * 60 * 60;

export type PushReport = {
  recipients: number;
  tokens: number;
  sent: number;
  failed: number;
  pruned: number;
  skipped?: "no_config" | "no_recipients" | "no_tokens";
};

export type PushDeps = {
  /** `undefined` = read from the environment; `null` = APNs not configured. */
  config?: ApnsConfig | null;
  send?: typeof sendApnsRequest;
  /** `undefined` = read from the environment; `null` = FCM not configured (Android PRD S-3). */
  fcmConfig?: FcmConfig | null;
  sendFcm?: typeof sendFcmRequest;
};

type DeviceTokenRow = { token: string; user_id: string; platform: string };

/** The platforms a push can reach right now: each needs its sender configured. */
function platformsFor(apns: ApnsConfig | null, fcm: FcmConfig | null): string[] {
  const out: string[] = [];
  if (apns) out.push("ios");
  if (fcm) out.push("android");
  return out;
}

/** Notification Center shows about this much of a body before truncating. */
const BODY_LIMIT = 160;

export function truncateBody(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > BODY_LIMIT ? `${oneLine.slice(0, BODY_LIMIT - 1)}…` : oneLine;
}

/**
 * The exact APNs JSON for a message (PRD §6.6 "Payload shape"), addressed to
 * `recipientUserId` when given. `gradus.uid` lets the apps refuse a Reply or a
 * tap on a notification left over from another account on the same phone
 * (household members share rooms, so the server alone can't tell).
 */
export function pushPayload(
  message: PushMessage,
  recipientUserId?: string,
): {
  payload: Record<string, unknown>;
  pushType: ApnsPushType;
  priority: 5 | 10;
} {
  const gradus = {
    type: message.type,
    route: message.route,
    v: 1,
    ...(recipientUserId ? { uid: recipientUserId } : {}),
  };
  if (message.silent) {
    return {
      payload: { aps: { "content-available": 1 }, gradus },
      pushType: "background",
      priority: 5,
    };
  }
  const aps: Record<string, unknown> = {
    alert: {
      ...(message.title ? { title: message.title } : {}),
      body: message.body ? truncateBody(message.body) : "",
    },
    sound: "default",
  };
  if (message.threadId) aps["thread-id"] = message.threadId;
  if (message.category) aps.category = message.category;
  return { payload: { aps, gradus }, pushType: "alert", priority: 10 };
}

/**
 * The FCM data message for `message` (Android PRD §6.6, S-3), addressed to
 * `recipientUserId`. Data-only, strings only: the same `type`, `route`, `v`
 * and `uid` the APNs payload carries under `gradus`, plus the title, body,
 * `threadId`, `category` and `collapseId` the app renders from. Silent pokes
 * carry no title, body or category and go at normal priority; everything
 * user-visible is high priority and must post a notification.
 */
export function fcmPayload(
  message: PushMessage,
  recipientUserId?: string,
): { data: Record<string, string>; priority: FcmPriority } {
  const data: Record<string, string> = {
    type: message.type,
    route: message.route,
    v: "1",
    ...(recipientUserId ? { uid: recipientUserId } : {}),
  };
  if (message.silent) {
    data.silent = "1";
    return { data, priority: "normal" };
  }
  if (message.title) data.title = message.title;
  data.body = message.body ? truncateBody(message.body) : "";
  if (message.threadId) data.threadId = message.threadId;
  if (message.category) data.category = message.category;
  // The app's notification tag reads `collapseId` (gradus-android `PushMessage.parse`);
  // FCM's own `collapse_key` delivery option is set beside it by the sender.
  if (message.collapseId) data.collapseId = message.collapseId;
  return { data, priority: "high" };
}

let warnedNoConfig = false;

/**
 * Send `message` to every iOS and Android device of every user in `userIds`
 * (APNs and FCM, each when configured). Duplicates and empty ids are
 * ignored. Dead tokens are deleted. Never throws.
 */
export async function notifyUsers(
  admin: Admin,
  userIds: Iterable<string>,
  message: PushMessage,
  deps: PushDeps = {},
): Promise<PushReport> {
  const ids = Array.from(new Set(Array.from(userIds).filter((id) => !!id)));
  const report: PushReport = { recipients: ids.length, tokens: 0, sent: 0, failed: 0, pruned: 0 };
  if (ids.length === 0) return { ...report, skipped: "no_recipients" };
  // The inbox row comes first and doesn't depend on APNs config or tokens, so
  // a user with push off still sees it in the app. Never throws.
  const inboxTitle = message.title ?? message.body;
  if (!message.silent && message.inbox !== false && inboxTitle) {
    await recordNotifications(admin, ids, {
      type: message.type,
      title: inboxTitle,
      body: message.title ? message.body : undefined,
      route: message.route,
      collapseKey: message.collapseId,
      actorUserId: message.actorUserId,
      athleteId: message.athleteId,
    });
  }
  try {
    return await notifyUsersUnguarded(admin, ids, message, deps, report);
  } catch (err) {
    // "Never throws" is the contract every trigger relies on.
    console.error("[push] notifyUsers failed", err instanceof Error ? err.message : err);
    return report;
  }
}

async function notifyUsersUnguarded(
  admin: Admin,
  ids: string[],
  message: PushMessage,
  deps: PushDeps,
  report: PushReport,
): Promise<PushReport> {
  const config = deps.config === undefined ? apnsConfigFromEnv() : deps.config;
  const fcm = deps.fcmConfig === undefined ? fcmConfigFromEnv() : deps.fcmConfig;
  const platforms = platformsFor(config, fcm);
  if (platforms.length === 0) {
    if (!warnedNoConfig) {
      warnedNoConfig = true;
      console.warn(
        "[push] neither APNs (APNS_KEY_P8 / APNS_KEY_ID / APPLE_TEAM_ID) nor FCM (FCM_PROJECT_ID / FCM_CLIENT_EMAIL / FCM_PRIVATE_KEY) is configured; pushes are skipped",
      );
    }
    return { ...report, skipped: "no_config" };
  }

  const tokensRes = await admin
    .from("device_tokens")
    .select("token, user_id, platform")
    .in("user_id", ids)
    .in("platform", platforms);
  if (tokensRes.error) {
    console.error("[push] device_tokens lookup failed", tokensRes.error);
    return report;
  }
  const tokens = (tokensRes.data ?? []) as DeviceTokenRow[];
  report.tokens = tokens.length;
  if (tokens.length === 0) return { ...report, skipped: "no_tokens" };

  // One payload per recipient: each names its own user in `gradus.uid` / `uid`.
  const built = new Map<string, ReturnType<typeof pushPayload>>();
  const payloadFor = (userId: string) => {
    let entry = built.get(userId);
    if (!entry) {
      entry = pushPayload(message, userId);
      built.set(userId, entry);
    }
    return entry;
  };
  const send = deps.send ?? sendApnsRequest;
  const sendFcm = deps.sendFcm ?? sendFcmRequest;
  const ttl = message.expiresInSeconds ?? (message.silent ? 0 : DEFAULT_ALERT_EXPIRY_SECONDS);
  const expiration = ttl > 0 ? Math.floor(Date.now() / 1000) + ttl : 0;
  const outcomes = await Promise.all(
    tokens.map(async (row) => {
      if (row.platform === "android") {
        const { data, priority } = fcmPayload(message, row.user_id);
        const outcome = await (fcm
          ? sendFcm(fcm, {
              token: row.token,
              data,
              priority,
              ttlSeconds: ttl,
              ...(message.collapseId ? { collapseKey: message.collapseId } : {}),
            })
          : Promise.resolve({ ok: false as const, status: 0, reason: "NoFcmConfig", dead: false }));
        return { row, outcome };
      }
      const { payload, pushType, priority } = payloadFor(row.user_id);
      const req: ApnsRequest = {
        token: row.token,
        payload,
        pushType,
        priority,
        expiration,
        ...(message.collapseId ? { collapseId: message.collapseId } : {}),
      };
      return {
        row,
        outcome: config
          ? await send(config, req)
          : { ok: false as const, status: 0, reason: "NoApnsConfig", dead: false },
      };
    }),
  );

  const dead: string[] = [];
  for (const { row, outcome } of outcomes) {
    if (outcome.ok) {
      report.sent += 1;
      continue;
    }
    report.failed += 1;
    if (outcome.dead) dead.push(row.token);
    else
      console.warn("[push] send failed", {
        status: outcome.status,
        reason: outcome.reason,
        type: message.type,
      });
  }

  if (dead.length) {
    const del = await admin.from("device_tokens").delete().in("token", dead);
    if (del.error) console.error("[push] pruning dead tokens failed", del.error);
    else report.pruned = dead.length;
  }
  return report;
}

/**
 * Many notifications in one go (a plan shared with a whole squad): each item
 * has its own recipients and message. Unlike calling `notifyUsers` per item,
 * the device tokens are read once for everyone, the sends run a bounded
 * number at a time, and every inbox row is recorded before the first push
 * goes out, so a run cut short by the runtime costs late recipients the push
 * but never the row in the app. Never throws.
 */
export async function notifyMany(
  admin: Admin,
  items: Array<{ userIds: string[]; message: PushMessage }>,
  deps: PushDeps = {},
): Promise<PushReport> {
  const batches = items
    .map((item) => ({
      userIds: Array.from(new Set(item.userIds.filter((id) => !!id))),
      message: item.message,
    }))
    .filter((item) => item.userIds.length > 0);
  const everyone = Array.from(new Set(batches.flatMap((b) => b.userIds)));
  const report: PushReport = {
    recipients: everyone.length,
    tokens: 0,
    sent: 0,
    failed: 0,
    pruned: 0,
  };
  if (!everyone.length) return { ...report, skipped: "no_recipients" };
  try {
    await eachLimited(batches, 6, async ({ userIds, message }) => {
      const inboxTitle = message.title ?? message.body;
      if (message.silent || message.inbox === false || !inboxTitle) return;
      await recordNotifications(admin, userIds, {
        type: message.type,
        title: inboxTitle,
        body: message.title ? message.body : undefined,
        route: message.route,
        collapseKey: message.collapseId,
        actorUserId: message.actorUserId,
        athleteId: message.athleteId,
      });
    });

    const config = deps.config === undefined ? apnsConfigFromEnv() : deps.config;
    const fcm = deps.fcmConfig === undefined ? fcmConfigFromEnv() : deps.fcmConfig;
    const platforms = platformsFor(config, fcm);
    if (platforms.length === 0) return { ...report, skipped: "no_config" };

    const tokensByUser = new Map<string, { token: string; platform: string }[]>();
    for (const ids of chunks(everyone)) {
      const res = await admin
        .from("device_tokens")
        .select("token, user_id, platform")
        .in("user_id", ids)
        .in("platform", platforms);
      if (res.error) {
        console.error("[push] device_tokens lookup failed", res.error);
        continue;
      }
      for (const row of (res.data ?? []) as DeviceTokenRow[]) {
        const entry = { token: row.token, platform: row.platform };
        const list = tokensByUser.get(row.user_id);
        if (list) list.push(entry);
        else tokensByUser.set(row.user_id, [entry]);
        report.tokens += 1;
      }
    }
    if (!report.tokens) return { ...report, skipped: "no_tokens" };

    const send = deps.send ?? sendApnsRequest;
    const sendFcm = deps.sendFcm ?? sendFcmRequest;
    const sends = batches.flatMap(({ userIds, message }) =>
      userIds.flatMap((userId) =>
        (tokensByUser.get(userId) ?? []).map(({ token, platform }) => ({
          userId,
          token,
          platform,
          message,
        })),
      ),
    );
    const dead: string[] = [];
    await eachLimited(sends, 20, async ({ userId, token, platform, message }) => {
      const ttl = message.expiresInSeconds ?? (message.silent ? 0 : DEFAULT_ALERT_EXPIRY_SECONDS);
      let outcome;
      if (platform === "android") {
        const { data, priority } = fcmPayload(message, userId);
        outcome = fcm
          ? await sendFcm(fcm, {
              token,
              data,
              priority,
              ttlSeconds: ttl,
              ...(message.collapseId ? { collapseKey: message.collapseId } : {}),
            })
          : { ok: false as const, status: 0, reason: "NoFcmConfig", dead: false };
      } else {
        const { payload, pushType, priority } = pushPayload(message, userId);
        outcome = config
          ? await send(config, {
              token,
              payload,
              pushType,
              priority,
              expiration: ttl > 0 ? Math.floor(Date.now() / 1000) + ttl : 0,
              ...(message.collapseId ? { collapseId: message.collapseId } : {}),
            })
          : { ok: false as const, status: 0, reason: "NoApnsConfig", dead: false };
      }
      if (outcome.ok) {
        report.sent += 1;
        return;
      }
      report.failed += 1;
      if (outcome.dead) dead.push(token);
      else
        console.warn("[push] send failed", {
          status: outcome.status,
          reason: outcome.reason,
          type: message.type,
        });
    });
    for (const tokens of chunks(dead)) {
      const del = await admin.from("device_tokens").delete().in("token", tokens);
      if (del.error) console.error("[push] pruning dead tokens failed", del.error);
      else report.pruned += tokens.length;
    }
  } catch (err) {
    console.error("[push] notifyMany failed", err instanceof Error ? err.message : err);
  }
  return report;
}

/* ------------------------------------------------------------- recipients */

export async function coachUserId(admin: Admin, coachId: string): Promise<string | null> {
  const res = await admin.from("coach_profiles").select("user_id").eq("id", coachId).maybeSingle();
  return (res.data as { user_id: string } | null)?.user_id ?? null;
}

export async function parentUserId(admin: Admin, parentId: string): Promise<string | null> {
  const res = await admin
    .from("parent_profiles")
    .select("user_id")
    .eq("id", parentId)
    .maybeSingle();
  return (res.data as { user_id: string } | null)?.user_id ?? null;
}

/**
 * Everyone who should hear about something that happened to an athlete:
 * the athlete's own account (if they have a login), the primary parent, and
 * co-guardians while the primary parent's Team plan is active.
 */
export async function athleteHouseholdUserIds(
  admin: Admin,
  athleteId: string,
  opts: { includeAthlete?: boolean } = {},
): Promise<string[]> {
  const athleteRes = await admin
    .from("athletes")
    .select("user_id, parent_id")
    .eq("id", athleteId)
    .maybeSingle();
  const athlete = athleteRes.data as { user_id: string | null; parent_id: string | null } | null;
  if (!athlete) return [];

  const out = new Set<string>();
  if (opts.includeAthlete !== false && athlete.user_id) out.add(athlete.user_id);

  if (athlete.parent_id) {
    const primary = await parentUserId(admin, athlete.parent_id);
    if (primary) out.add(primary);

    if (await teamPlanActive(admin, athlete.parent_id)) {
      const co = await admin
        .from("athlete_guardians")
        .select("parent_id")
        .eq("athlete_id", athleteId);
      const coParentIds = ((co.data ?? []) as { parent_id: string }[])
        .map((r) => r.parent_id)
        .filter((id) => id !== athlete.parent_id);
      if (coParentIds.length) {
        const users = await admin.from("parent_profiles").select("user_id").in("id", coParentIds);
        for (const r of (users.data ?? []) as { user_id: string }[]) out.add(r.user_id);
      }
    }
  }
  return Array.from(out);
}

/**
 * `athleteHouseholdUserIds` for many athletes at once, in a fixed handful of
 * reads however many there are: athlete id → the user ids to tell. The same
 * rule: the athlete's own login, the primary parent, and co-guardians while
 * the primary parent's Team plan is active.
 */
export async function householdsUserIds(
  admin: Admin,
  athleteIds: string[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, Set<string>>();
  const ids = Array.from(new Set(athleteIds.filter((id) => !!id)));
  if (!ids.length) return new Map();

  const athletes: { id: string; user_id: string | null; parent_id: string | null }[] = [];
  for (const part of chunks(ids)) {
    const res = await admin.from("athletes").select("id, user_id, parent_id").in("id", part);
    athletes.push(...((res.data ?? []) as typeof athletes));
  }
  type ParentRow = {
    id: string;
    user_id: string | null;
    subscription_status: string | null;
    current_period_end: string | null;
  };
  const parents = new Map<string, ParentRow>();
  const loadParents = async (parentIds: string[]) => {
    const missing = Array.from(new Set(parentIds)).filter((id) => !parents.has(id));
    for (const part of chunks(missing)) {
      const res = await admin
        .from("parent_profiles")
        .select("id, user_id, subscription_status, current_period_end")
        .in("id", part);
      for (const row of (res.data ?? []) as ParentRow[]) parents.set(row.id, row);
    }
  };
  await loadParents(athletes.map((a) => a.parent_id).filter((id): id is string => !!id));

  const withTeam: string[] = [];
  for (const athlete of athletes) {
    const users = new Set<string>();
    if (athlete.user_id) users.add(athlete.user_id);
    const primary = athlete.parent_id ? parents.get(athlete.parent_id) : undefined;
    if (primary?.user_id) users.add(primary.user_id);
    if (primary && teamPlanActiveFrom(primary)) withTeam.push(athlete.id);
    out.set(athlete.id, users);
  }

  const guardians: { athlete_id: string; parent_id: string }[] = [];
  for (const part of chunks(withTeam)) {
    const res = await admin
      .from("athlete_guardians")
      .select("athlete_id, parent_id")
      .in("athlete_id", part);
    guardians.push(...((res.data ?? []) as typeof guardians));
  }
  await loadParents(guardians.map((g) => g.parent_id));
  for (const g of guardians) {
    const userId = parents.get(g.parent_id)?.user_id;
    if (userId) out.get(g.athlete_id)?.add(userId);
  }
  return new Map(Array.from(out, ([id, users]) => [id, Array.from(users)]));
}

/** Drop anyone who blocked the sender, or whom the sender blocked. */
export async function withoutBlocked(
  admin: Admin,
  senderUserId: string,
  userIds: string[],
): Promise<string[]> {
  const candidates = userIds.filter((id) => id !== senderUserId);
  if (candidates.length === 0) return [];
  const [theyBlocked, iBlocked] = await Promise.all([
    admin
      .from("user_blocks")
      .select("blocker_user_id")
      .eq("blocked_user_id", senderUserId)
      .in("blocker_user_id", candidates),
    admin
      .from("user_blocks")
      .select("blocked_user_id")
      .eq("blocker_user_id", senderUserId)
      .in("blocked_user_id", candidates),
  ]);
  const excluded = new Set<string>();
  for (const r of (theyBlocked.data ?? []) as { blocker_user_id: string }[])
    excluded.add(r.blocker_user_id);
  for (const r of (iBlocked.data ?? []) as { blocked_user_id: string }[])
    excluded.add(r.blocked_user_id);
  return candidates.filter((id) => !excluded.has(id));
}
