import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { ApiError } from "./api/errors";
import type { MarketplaceCoachDTO } from "./marketplace-plans.server";

/**
 * The public coach page (`/coaches/profile?coachId=…`, the link the app's coach profile
 * shares and copies): the same profile the marketplace shows, for anyone, signed in or
 * not. Only a coach the marketplace lists (Coach Pro, no club, not suspended) has one; any
 * other id, or one that isn't a uuid, is null (the page's "not found").
 */
export const getPublicCoachProfile = createServerFn({ method: "GET" })
  .inputValidator((input) => z.object({ coachId: z.string().min(1).max(100) }).parse(input))
  .handler(async ({ data }): Promise<MarketplaceCoachDTO | null> => {
    if (!z.string().uuid().safeParse(data.coachId).success) return null;
    const [{ supabaseAdmin }, { getMarketplaceCoach }] = await Promise.all([
      import("@/integrations/supabase/client.server"),
      import("./marketplace-plans.server"),
    ]);
    try {
      return await getMarketplaceCoach({ userId: null, admin: supabaseAdmin }, data.coachId);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  });
