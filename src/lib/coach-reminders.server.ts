/**
 * Coach reminders, run hourly by `/api/public/hooks/coach-reminders`
 * (migrations 20261201140000_coach_reminders_sent, 20261201140100_coach_reminders_cron).
 * Times are America/New_York, like the lesson reminders and practice nudges (there's no
 * per-coach timezone yet). Each goes out as a push and an inbox notification.
 *
 * Unfinished draft (client, 2026-12-09: "1x per week until they dismiss"): a marketplace
 * draft the coach started (a real title, or a move), once a week after its last edit (7, 14,
 * 21 … days) until the coach dismisses the reminder by clearing it from their inbox. Editing
 * the draft starts over, dismissed or not. Coach Pro only (they're the ones who can publish),
 * one draft reminder a coach a day, several drafts in one ("You have 3 unfinished plans").
 * Sent 10 AM–1 PM.
 *
 * Earnings waiting on payout setup (client, 2026-12-09): sales delivered while the coach
 * isn't on Stripe (`awaiting_coach_setup`). The first 24 hours after the first waiting sale
 * (8 AM–9 PM), then every 7 days with no maximum (10 AM–1 PM). Setting up payouts stops them.
 * Once money has waited longer than a month, support@gradussports.com gets one email about
 * that coach, so the team can help them get paid.
 *
 * Suspended sellers get neither. Each reminder is claimed in `coach_reminders_sent`
 * before it's pushed, so a retried run never sends one twice.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { buildAppEmailPayload } from "./email-queue-payload";
import { notifyUsers, type PushDeps } from "./push-notify.server";
import { suspendedCoachIds } from "./seller-suspension.server";

type Admin = SupabaseClient<Database>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = { from: (table: string) => any; rpc: (fn: string, args: object) => any };
const untyped = (client: Admin) => client as unknown as Untyped;

const TZ = "America/New_York";
const DAY_MS = 24 * 60 * 60 * 1000;
/** Draft reminders: every this many days after the last edit, until dismissed. */
export const DRAFT_REPEAT_DAYS = 7;
/** The first payout reminder: this long after the first waiting sale. */
export const PAYOUT_FIRST_AFTER_MS = 24 * 60 * 60 * 1000;
/** Payout reminders after the first: every this many days, no maximum. */
export const PAYOUT_REPEAT_DAYS = 7;
/** Money waiting longer than this flags the coach to support (once per wait). */
export const PAYOUT_FLAG_AFTER_DAYS = 30;
export const PAYOUT_FLAG_RECIPIENTS = ["support@gradussports.com"];
/** New York hours the reminders go out (start inclusive, end exclusive). */
export const MORNING_HOURS = [10, 13] as const;
export const DAYTIME_HOURS = [8, 21] as const;
const UNTITLED = "Untitled plan";

/** The New York date and hour of `now`. */
export function newYorkClock(now: Date): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

const within = (hour: number, [from, to]: readonly [number, number]) => hour >= from && hour < to;

/**
 * Which draft reminder is due for one draft, if any: week n of being idle is stage n (7 days
 * is 1, 14 days is 2, …), each once. A missed week isn't made up: only the current one goes.
 * Nothing once the coach dismissed this draft's reminders (until they edit it again).
 */
export function draftStageDue(
  idleMs: number,
  sentStages: Set<number>,
  dismissed = false,
): number | null {
  if (dismissed) return null;
  const week = Math.floor(idleMs / (DRAFT_REPEAT_DAYS * DAY_MS));
  if (week < 1 || sentStages.has(week)) return null;
  return week;
}

/**
 * Which payout reminder is due: the first 24 hours after the first waiting sale (any daytime
 * hour), then (mornings only) 7 days after the last one sent, with no maximum.
 */
export function payoutStageDue(args: {
  sentCount: number;
  waitingSinceMs: number;
  lastSentAt: Date | null;
  now: Date;
  hour: number;
}): number | null {
  const { sentCount, waitingSinceMs, lastSentAt, now, hour } = args;
  if (sentCount === 0) {
    return within(hour, DAYTIME_HOURS) && waitingSinceMs >= PAYOUT_FIRST_AFTER_MS ? 1 : null;
  }
  if (!within(hour, MORNING_HOURS)) return null;
  if (lastSentAt && now.getTime() - lastSentAt.getTime() >= PAYOUT_REPEAT_DAYS * DAY_MS) {
    return sentCount + 1;
  }
  return null;
}

const money = (cents: number) =>
  `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The draft reminder's words and where it opens. */
export function draftMessage(drafts: { id: string; title: string }[]) {
  if (drafts.length === 1) {
    const d = drafts[0]!;
    const named = d.title.trim() && d.title.trim() !== UNTITLED;
    return {
      title: "Finish your plan",
      body: named
        ? `"${d.title.trim()}" is almost ready. Finish it and publish it to the Marketplace.`
        : "Your draft plan is almost ready. Finish it and publish it to the Marketplace.",
      route: `plans/${d.id}`,
    };
  }
  return {
    title: "Finish your plans",
    body: `You have ${drafts.length} unfinished plans. Finish them and publish them to the Marketplace.`,
    route: "marketplace/seller",
  };
}

/** The payout reminder's words: the first celebrates the sale. */
export function payoutMessage(stage: number, waitingCents: number, sales: number) {
  const amount = money(waitingCents);
  if (stage === 1) {
    return {
      title: "You made a sale!",
      body: `Set up payouts to get paid. ${amount} in sales is waiting for you.`,
      route: "marketplace/seller",
    };
  }
  return {
    title: "Your earnings are waiting",
    body: `${amount} from ${sales} ${sales === 1 ? "sale" : "sales"} is waiting for you. Set up payouts to receive it.`,
    route: "marketplace/seller",
  };
}

type Coach = {
  id: string;
  user_id: string;
  stripe_connect_account_id: string | null;
  stripe_connect_charges_enabled: boolean | null;
  stripe_connect_payouts_enabled: boolean | null;
};
type SentRow = {
  coach_id: string;
  /** `draft_dismissed`: the coach cleared a draft reminder (plan_id, anchor_at: that edit).
   *  `payout_flag`: support was emailed about this wait (anchor_at: the oldest waiting sale). */
  kind: "draft" | "payout_setup" | "draft_dismissed" | "payout_flag";
  plan_id: string | null;
  stage: number;
  anchor_at: string;
  local_date: string;
  sent_at: string;
};

const payoutsReady = (c: Coach) =>
  !!c.stripe_connect_account_id &&
  c.stripe_connect_charges_enabled === true &&
  c.stripe_connect_payouts_enabled === true;

const sameInstant = (a: string, b: string) => new Date(a).getTime() === new Date(b).getTime();

/** Claims a reminder; false when another run already did (or the write failed). */
async function claim(admin: Admin, row: Omit<SentRow, "sent_at">): Promise<boolean> {
  const { error } = await untyped(admin).from("coach_reminders_sent").insert(row);
  if (!error) return true;
  if (error.code !== "23505") console.error("[coach-reminders] claim failed", error);
  return false;
}

export interface CoachRemindersReport {
  drafts: number;
  payouts: number;
  /** Coaches flagged to support for money waiting over a month. */
  flags: number;
}

export async function runCoachReminders(
  ctx: { admin: Admin; now?: Date },
  deps: PushDeps = {},
): Promise<CoachRemindersReport> {
  const { admin } = ctx;
  const now = ctx.now ?? new Date();
  const { date: today, hour } = newYorkClock(now);
  const report: CoachRemindersReport = { drafts: 0, payouts: 0, flags: 0 };
  // Nothing goes out at night: skip the reads too.
  if (!within(hour, DAYTIME_HOURS)) return report;

  const [draftsRes, waitingRes, suspended] = await Promise.all([
    untyped(admin)
      .from("plans")
      .select("id, coach_id, title, updated_at")
      .is("athlete_id", null)
      .eq("kind", "plan")
      .eq("status", "draft")
      .is("deleted_at", null),
    untyped(admin)
      .from("plan_purchases")
      .select("coach_id, amount_cents, created_at")
      .eq("status", "fulfilled")
      .eq("payment_status", "awaiting_coach_setup"),
    suspendedCoachIds(admin),
  ]);
  if (draftsRes.error) throw draftsRes.error;
  if (waitingRes.error) throw waitingRes.error;
  const drafts = (draftsRes.data ?? []) as {
    id: string;
    coach_id: string;
    title: string | null;
    updated_at: string;
  }[];
  const waiting = (waitingRes.data ?? []) as {
    coach_id: string;
    amount_cents: number;
    created_at: string;
  }[];

  const coachIds = Array.from(
    new Set([...drafts.map((d) => d.coach_id), ...waiting.map((w) => w.coach_id)]),
  ).filter((id) => !suspended.has(id));
  if (coachIds.length === 0) return report;

  const [coachesRes, sentRes, movesRes] = await Promise.all([
    untyped(admin)
      .from("coach_profiles")
      .select(
        "id, user_id, stripe_connect_account_id, stripe_connect_charges_enabled, stripe_connect_payouts_enabled",
      )
      .in("id", coachIds),
    untyped(admin)
      .from("coach_reminders_sent")
      .select("coach_id, kind, plan_id, stage, anchor_at, local_date, sent_at")
      .in("coach_id", coachIds),
    drafts.length
      ? untyped(admin)
          .from("plan_moves")
          .select("plan_id, created_at")
          .in(
            "plan_id",
            drafts.map((d) => d.id),
          )
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (coachesRes.error) throw coachesRes.error;
  if (sentRes.error) throw sentRes.error;
  if (movesRes.error) throw movesRes.error;
  const coaches = new Map(((coachesRes.data ?? []) as Coach[]).map((c) => [c.id, c]));
  const sent = (sentRes.data ?? []) as SentRow[];
  const lastMove = new Map<string, number>();
  for (const m of (movesRes.data ?? []) as { plan_id: string; created_at: string }[]) {
    lastMove.set(
      m.plan_id,
      Math.max(lastMove.get(m.plan_id) ?? 0, new Date(m.created_at).getTime()),
    );
  }
  const sentToday = (coachId: string, kind: SentRow["kind"]) =>
    sent.some((s) => s.coach_id === coachId && s.kind === kind && s.local_date === today);

  /* ----------------------------------------------------------- drafts */
  if (within(hour, MORNING_HOURS)) {
    const byCoach = new Map<string, typeof drafts>();
    for (const d of drafts) {
      if (!coaches.has(d.coach_id)) continue;
      // Started: a real title, or at least one move.
      const title = (d.title ?? "").trim();
      if ((!title || title === UNTITLED) && !lastMove.has(d.id)) continue;
      byCoach.set(d.coach_id, [...(byCoach.get(d.coach_id) ?? []), d]);
    }
    for (const [coachId, list] of byCoach) {
      if (sentToday(coachId, "draft")) continue;
      const tier = await untyped(admin).rpc("coach_effective_tier", { _coach_id: coachId });
      if (tier.error || tier.data !== "coach_pro") continue;
      const claimed: { id: string; title: string }[] = [];
      for (const d of list) {
        const editedMs = Math.max(new Date(d.updated_at).getTime(), lastMove.get(d.id) ?? 0);
        const anchor = new Date(editedMs).toISOString();
        const forThisEdit = sent.filter(
          (s) => s.plan_id === d.id && sameInstant(s.anchor_at, anchor),
        );
        const stages = new Set(forThisEdit.filter((s) => s.kind === "draft").map((s) => s.stage));
        const dismissed = forThisEdit.some((s) => s.kind === "draft_dismissed");
        const stage = draftStageDue(now.getTime() - editedMs, stages, dismissed);
        if (!stage) continue;
        const ok = await claim(admin, {
          coach_id: coachId,
          kind: "draft",
          plan_id: d.id,
          stage,
          anchor_at: anchor,
          local_date: today,
        });
        if (ok) claimed.push({ id: d.id, title: d.title ?? "" });
      }
      if (claimed.length === 0) continue;
      const msg = draftMessage(claimed);
      await notifyUsers(
        admin,
        [coaches.get(coachId)!.user_id],
        { type: "draft_reminder", ...msg, collapseId: `draft-reminder:${coachId}` },
        deps,
      );
      report.drafts += 1;
    }
  }

  /* ---------------------------------------------------------- payouts */
  const waitingByCoach = new Map<string, { cents: number; sales: number; since: number }>();
  for (const w of waiting) {
    const cur = waitingByCoach.get(w.coach_id) ?? { cents: 0, sales: 0, since: Infinity };
    cur.cents += w.amount_cents;
    cur.sales += 1;
    cur.since = Math.min(cur.since, new Date(w.created_at).getTime());
    waitingByCoach.set(w.coach_id, cur);
  }
  for (const [coachId, w] of waitingByCoach) {
    const coach = coaches.get(coachId);
    if (!coach || payoutsReady(coach)) continue;
    const anchor = new Date(w.since).toISOString();
    // Waiting over a month: support hears about it once, so they can help get the coach paid.
    if (now.getTime() - w.since > PAYOUT_FLAG_AFTER_DAYS * DAY_MS) {
      const flagged = sent.some(
        (s) =>
          s.coach_id === coachId && s.kind === "payout_flag" && sameInstant(s.anchor_at, anchor),
      );
      if (
        !flagged &&
        (await claim(admin, {
          coach_id: coachId,
          kind: "payout_flag",
          plan_id: null,
          stage: 1,
          anchor_at: anchor,
          local_date: today,
        }))
      ) {
        await emailPayoutFlag(admin, coach, w, anchor);
        report.flags += 1;
      }
    }
    if (sentToday(coachId, "payout_setup")) continue;
    const earlier = sent
      .filter(
        (s) =>
          s.coach_id === coachId && s.kind === "payout_setup" && sameInstant(s.anchor_at, anchor),
      )
      .sort((a, b) => a.stage - b.stage);
    const last = earlier[earlier.length - 1];
    const stage = payoutStageDue({
      sentCount: earlier.length,
      waitingSinceMs: now.getTime() - w.since,
      lastSentAt: last ? new Date(last.sent_at) : null,
      now,
      hour,
    });
    if (!stage) continue;
    const ok = await claim(admin, {
      coach_id: coachId,
      kind: "payout_setup",
      plan_id: null,
      stage,
      anchor_at: anchor,
      local_date: today,
    });
    if (!ok) continue;
    await notifyUsers(
      admin,
      [coach.user_id],
      {
        type: "payout_reminder",
        ...payoutMessage(stage, w.cents, w.sales),
        collapseId: `payout-reminder:${coachId}`,
      },
      deps,
    );
    report.payouts += 1;
  }
  return report;
}

const SITE_NAME = "Gradus Training";
const SENDER_DOMAIN = "support.gradussports.com";
const FROM_DOMAIN = "gradussports.com";
const SITE_URL = "https://gradus.training";

/** The support email for a coach whose sales have waited on payout setup over a month. */
export function payoutFlagEmail(args: {
  coachName: string;
  coachEmail: string | null;
  coachId: string;
  waitingCents: number;
  sales: number;
  waitingSince: string;
  now: Date;
}) {
  const days = Math.floor((args.now.getTime() - new Date(args.waitingSince).getTime()) / DAY_MS);
  const subject = `Coach waiting on payouts for ${days} days: ${args.coachName}`;
  const lines = [
    `${args.coachName} has had sales waiting on payout setup for ${days} days.`,
    `Coach: ${args.coachName}${args.coachEmail ? ` <${args.coachEmail}>` : ""}`,
    `Coach id: ${args.coachId}`,
    `Waiting: ${money(args.waitingCents)} from ${args.sales} ${args.sales === 1 ? "sale" : "sales"}`,
    `Oldest waiting sale: ${args.waitingSince.slice(0, 10)}`,
    "They still get a reminder in the app every week. Reach out to help them set up payouts.",
    `Admin: ${SITE_URL}/admin`,
  ];
  return { subject, lines };
}

/** Best effort: a failed email never stops the run (the claim keeps it to one try a wait). */
async function emailPayoutFlag(
  admin: Admin,
  coach: Coach,
  w: { cents: number; sales: number; since: number },
  anchor: string,
) {
  try {
    const [profile, user] = await Promise.all([
      untyped(admin)
        .from("coach_profiles")
        .select("first_name, last_name")
        .eq("id", coach.id)
        .maybeSingle(),
      // The email address is a nice-to-have: the flag goes out without it.
      (async () => {
        try {
          return await admin.auth.admin.getUserById(coach.user_id);
        } catch {
          return null;
        }
      })(),
    ]);
    const p = profile?.data as { first_name?: string; last_name?: string } | null;
    const coachName = `${p?.first_name ?? ""} ${p?.last_name ?? ""}`.trim() || "A coach";
    const { subject, lines } = payoutFlagEmail({
      coachName,
      coachEmail: user?.data?.user?.email ?? null,
      coachId: coach.id,
      waitingCents: w.cents,
      sales: w.sales,
      waitingSince: anchor,
      now: new Date(),
    });
    const text = lines.join("\n");
    const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const html = `<div style="font-family:system-ui,sans-serif;font-size:14px;line-height:1.6">${lines
      .map((l) => `<p style="margin:0 0 6px">${esc(l)}</p>`)
      .join("")}</div>`;
    for (const to of PAYOUT_FLAG_RECIPIENTS) {
      const messageId = `payout-flag-${coach.id}-${new Date(anchor).getTime()}-${to}`;
      const { error: logError } = await untyped(admin).from("email_send_log").insert({
        message_id: messageId,
        template_name: "coach-payout-flag",
        recipient_email: to,
        status: "pending",
      });
      if (logError) continue;
      const payload = buildAppEmailPayload({
        messageId,
        to,
        from: `${SITE_NAME} <noreply@${FROM_DOMAIN}>`,
        senderDomain: SENDER_DOMAIN,
        subject,
        html,
        text,
        label: "coach-payout-flag",
        idempotencyKey: messageId,
      });
      await untyped(admin).rpc("enqueue_email", { queue_name: "transactional_emails", payload });
    }
  } catch (error) {
    console.error("[coach-reminders] payout flag email failed", error);
  }
}

/**
 * The coach cleared a draft reminder from their inbox ("until they dismiss"): every draft it
 * covered stops reminding until that draft is edited again. Best effort, like the inbox clear.
 */
export async function dismissDraftReminders(admin: Admin, userId: string, now = new Date()) {
  try {
    const { data: coachRow } = await untyped(admin)
      .from("coach_profiles")
      .select("id")
      .eq("user_id", userId)
      .maybeSingle();
    const coachId = (coachRow as { id?: string } | null)?.id;
    if (!coachId) return;
    const { data } = await untyped(admin)
      .from("coach_reminders_sent")
      .select("plan_id, anchor_at")
      .eq("coach_id", coachId)
      .eq("kind", "draft");
    const latest = new Map<string, string>();
    for (const r of (data ?? []) as { plan_id: string; anchor_at: string }[]) {
      const cur = latest.get(r.plan_id);
      if (!cur || new Date(r.anchor_at) > new Date(cur)) latest.set(r.plan_id, r.anchor_at);
    }
    const { date } = newYorkClock(now);
    for (const [planId, anchor] of latest) {
      await claim(admin, {
        coach_id: coachId,
        kind: "draft_dismissed",
        plan_id: planId,
        stage: 1,
        anchor_at: anchor,
        local_date: date,
      });
    }
  } catch (error) {
    console.error("[coach-reminders] dismiss failed", error);
  }
}
