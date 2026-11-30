/**
 * Coach reminders, run hourly by `/api/public/hooks/coach-reminders`
 * (migrations 20261201140000_coach_reminders_sent, 20261201140100_coach_reminders_cron).
 * Times are America/New_York, like the lesson reminders and practice nudges (there's no
 * per-coach timezone yet). Each goes out as a push and an inbox notification.
 *
 * Unfinished draft: a marketplace draft the coach started (a real title, or a move) and
 * hasn't touched for 3 days, then once more at 10 days, then never again. Editing it starts
 * over. Coach Pro only (they're the ones who can publish), one draft reminder a coach a
 * day, several drafts in one ("You have 3 unfinished plans"). Sent 10 AM–1 PM.
 *
 * Earnings waiting on payout setup: sales delivered while the coach isn't on Stripe
 * (`awaiting_coach_setup`). The first goes out within the hour of the first waiting sale
 * (8 AM–9 PM), then 2 days and 7 days after it, then weekly while money is still waiting
 * (10 AM–1 PM). Setting up payouts stops them.
 *
 * Suspended sellers get neither. Each reminder is claimed in `coach_reminders_sent`
 * before it's pushed, so a retried run never sends one twice.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { notifyUsers, type PushDeps } from "./push-notify.server";
import { suspendedCoachIds } from "./seller-suspension.server";

type Admin = SupabaseClient<Database>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = { from: (table: string) => any; rpc: (fn: string, args: object) => any };
const untyped = (client: Admin) => client as unknown as Untyped;

const TZ = "America/New_York";
const DAY_MS = 24 * 60 * 60 * 1000;
/** Draft reminders: days after the last edit. */
export const DRAFT_REMINDER_DAYS = [3, 10] as const;
/** Payout reminders after the first: days after the first waiting sale, then every 7 days. */
export const PAYOUT_REMINDER_DAYS = [2, 7] as const;
export const PAYOUT_REPEAT_DAYS = 7;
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
 * Which draft reminder is due for one draft, if any: 2 from 10 days idle (only once), else
 * 1 from 3 days idle. A draft already past 10 days gets the second only, never both.
 */
export function draftStageDue(idleMs: number, sentStages: Set<number>): 1 | 2 | null {
  if (sentStages.has(2)) return null;
  if (idleMs >= DRAFT_REMINDER_DAYS[1] * DAY_MS) return 2;
  if (idleMs >= DRAFT_REMINDER_DAYS[0] * DAY_MS && !sentStages.has(1)) return 1;
  return null;
}

/**
 * Which payout reminder is due: the first any daytime hour, then (mornings only) 2 and 7
 * days after the first waiting sale, then 7 days after the last one sent.
 */
export function payoutStageDue(args: {
  sentCount: number;
  waitingSinceMs: number;
  lastSentAt: Date | null;
  now: Date;
  hour: number;
}): number | null {
  const { sentCount, waitingSinceMs, lastSentAt, now, hour } = args;
  if (sentCount === 0) return within(hour, DAYTIME_HOURS) ? 1 : null;
  if (!within(hour, MORNING_HOURS)) return null;
  if (sentCount < PAYOUT_REMINDER_DAYS.length + 1) {
    return waitingSinceMs >= PAYOUT_REMINDER_DAYS[sentCount - 1]! * DAY_MS ? sentCount + 1 : null;
  }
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
  kind: "draft" | "payout_setup";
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
}

export async function runCoachReminders(
  ctx: { admin: Admin; now?: Date },
  deps: PushDeps = {},
): Promise<CoachRemindersReport> {
  const { admin } = ctx;
  const now = ctx.now ?? new Date();
  const { date: today, hour } = newYorkClock(now);
  const report: CoachRemindersReport = { drafts: 0, payouts: 0 };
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
        const stages = new Set(
          sent
            .filter(
              (s) => s.kind === "draft" && s.plan_id === d.id && sameInstant(s.anchor_at, anchor),
            )
            .map((s) => s.stage),
        );
        const stage = draftStageDue(now.getTime() - editedMs, stages);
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
    if (!coach || payoutsReady(coach) || sentToday(coachId, "payout_setup")) continue;
    const anchor = new Date(w.since).toISOString();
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
