/**
 * "Ask your parent to buy" on a marketplace plan: a minor athlete can't buy, so the app
 * tells their parent instead, with a push and an in-app notification. Tapping either
 * opens the same plan (`marketplace/coaches/<coachId>/plans/<planId>`), signed in or
 * after signing in.
 *
 * Recipients are the athlete's household without the athlete (`athleteHouseholdUserIds`):
 * the primary parent, and co-guardians while the parent's Team plan is active.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";
import { ApiError } from "./api/errors";
import { dbError } from "./db-error";
import { athleteHouseholdUserIds, notifyUsers, type PushDeps } from "./push-notify.server";
import { isSellerSuspended } from "./seller-suspension.server";

type Admin = SupabaseClient<Database>;

export const askParentOutput = z.object({
  ok: z.literal(true),
  /** How many parents (and co-guardians) were told. */
  notified: z.number().int(),
});

/** The notification route: the plan inside its coach's marketplace page. */
export function askParentRoute(coachId: string, planId: string): string {
  return `marketplace/coaches/${coachId}/plans/${planId}`;
}

export async function askParentToBuy(
  ctx: { userId: string; admin: Admin },
  planId: string,
  deps: PushDeps = {},
): Promise<z.infer<typeof askParentOutput>> {
  const { admin, userId } = ctx;
  const athleteRes = await admin
    .from("athletes")
    .select("id, first_name, parent_id")
    .eq("user_id", userId)
    .maybeSingle();
  if (athleteRes.error) dbError(athleteRes.error);
  const athlete = athleteRes.data as {
    id: string;
    first_name: string;
    parent_id: string | null;
  } | null;
  if (!athlete) {
    throw new ApiError({
      code: "forbidden",
      status: 403,
      message: "Only athletes can ask a parent to buy a plan.",
    });
  }

  // The same listing rule as the marketplace: active, Coach Pro, outside a club.
  const planRes = await admin
    .from("plans")
    .select(
      "id, title, status, listed, athlete_id, coach:coach_profiles!inner(id, first_name, last_name, subscription_tier, organization_id)",
    )
    .eq("id", planId)
    .maybeSingle();
  if (planRes.error) dbError(planRes.error);
  const plan = planRes.data as unknown as {
    id: string;
    title: string;
    status: string;
    listed?: boolean;
    athlete_id?: string | null;
    coach: {
      id: string;
      first_name: string;
      last_name: string;
      subscription_tier: string | null;
      organization_id: string | null;
    };
  } | null;
  if (
    !plan ||
    plan.status !== "active" ||
    plan.listed === false ||
    !!plan.athlete_id ||
    plan.coach.subscription_tier !== "coach_pro" ||
    plan.coach.organization_id !== null ||
    (await isSellerSuspended(admin, plan.coach.id))
  ) {
    throw new ApiError({ code: "not_found", status: 404, message: "Plan not found." });
  }

  const recipients = athlete.parent_id
    ? await athleteHouseholdUserIds(admin, athlete.id, { includeAthlete: false })
    : [];
  if (recipients.length === 0) {
    throw new ApiError({
      code: "no_parent",
      status: 422,
      message: "Your account isn't linked to a parent yet. Ask them to join Gradus first.",
    });
  }

  const name = athlete.first_name.trim() || "Your athlete";
  const coachName = `${plan.coach.first_name} ${plan.coach.last_name}`.trim();
  await notifyUsers(
    admin,
    recipients,
    {
      type: "marketplace_ask_parent",
      route: askParentRoute(plan.coach.id, plan.id),
      title: `${name} wants a plan`,
      body: coachName
        ? `${name} asked you to buy "${plan.title}" from Coach ${coachName}.`
        : `${name} asked you to buy "${plan.title}".`,
      // Asking again for the same plan replaces the earlier one instead of stacking.
      collapseId: `ask-parent:${athlete.id}:${plan.id}`,
      actorUserId: userId,
      athleteId: athlete.id,
    },
    deps,
  );
  return { ok: true, notified: recipients.length };
}
