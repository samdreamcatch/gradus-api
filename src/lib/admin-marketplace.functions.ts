/**
 * Admin › Marketplace server functions: reports, listings, sellers, purchase
 * lookup, and the coach contact for plan reports. Thin admin-checked wrappers
 * over src/lib/admin-marketplace.server.ts (read-only).
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { dbError } from "./db-error";

/* eslint-disable @typescript-eslint/no-explicit-any */
async function assertAdmin(context: { userId: string; supabase: any }) {
  const { data, error } = await context.supabase.rpc("has_role", {
    _user_id: context.userId,
    _role: "admin",
  });
  if (error) dbError(error);
  if (!data) throw new Error("Forbidden");
}

async function adminClient() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

export const adminMarketplaceOverview = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) =>
    z
      .object({
        days: z.number().int().positive().max(3650).nullable().default(30),
        includeTest: z.boolean().default(false),
      })
      .parse(input ?? {}),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context as any);
    const { marketplaceOverview } = await import("./admin-marketplace.server");
    return marketplaceOverview(await adminClient(), data);
  });

export const adminMarketplaceListings = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) =>
    z
      .object({
        view: z.enum(["all", "live", "recent"]).default("live"),
        q: z.string().max(200).default(""),
        includeTest: z.boolean().default(false),
      })
      .parse(input ?? {}),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context as any);
    const { marketplaceListings } = await import("./admin-marketplace.server");
    return marketplaceListings(await adminClient(), data);
  });

export const adminMarketplaceListing = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => z.object({ planId: z.string().uuid() }).parse(input))
  .handler(async ({ data, context }) => {
    await assertAdmin(context as any);
    const { marketplaceListing } = await import("./admin-marketplace.server");
    return marketplaceListing(await adminClient(), data.planId);
  });

export const adminMarketplaceSellers = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) =>
    z
      .object({ q: z.string().max(200).default(""), includeTest: z.boolean().default(false) })
      .parse(input ?? {}),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context as any);
    const { marketplaceSellers } = await import("./admin-marketplace.server");
    return marketplaceSellers(await adminClient(), data);
  });

export const adminMarketplaceSeller = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => z.object({ coachId: z.string().uuid() }).parse(input))
  .handler(async ({ data, context }) => {
    await assertAdmin(context as any);
    const { marketplaceSeller } = await import("./admin-marketplace.server");
    return marketplaceSeller(await adminClient(), data.coachId);
  });

export const adminLookupPurchases = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) =>
    z.object({ q: z.string().max(200).default("") }).parse(input ?? {}),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context as any);
    const { lookupPurchases } = await import("./admin-marketplace.server");
    return lookupPurchases(await adminClient(), data.q);
  });

export const adminCoachContact = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => z.object({ coachId: z.string().uuid() }).parse(input))
  .handler(async ({ data, context }) => {
    await assertAdmin(context as any);
    const { coachContact } = await import("./admin-marketplace.server");
    return coachContact(await adminClient(), data.coachId);
  });

/** A seller's verification: Stripe Identity's result, SafeSport, and any override. */
export const adminGetCoachVerification = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => z.object({ coachId: z.string().uuid() }).parse(input))
  .handler(async ({ data, context }) => {
    await assertAdmin(context as any);
    const { adminGetVerification } = await import("./coach-verification.server");
    return adminGetVerification(await adminClient(), data.coachId);
  });

/** Whether a seller is suspended, and why. */
export const adminGetSellerSuspension = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => z.object({ coachId: z.string().uuid() }).parse(input))
  .handler(async ({ data, context }) => {
    await assertAdmin(context as any);
    const { getSellerSuspension } = await import("./seller-suspension.server");
    return getSellerSuspension(await adminClient(), data.coachId);
  });

/** Suspends a seller (they can't sign in, and their plans are hidden) or restores them. */
export const adminSetSellerSuspended = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) =>
    z
      .discriminatedUnion("suspended", [
        z.object({
          coachId: z.string().uuid(),
          suspended: z.literal(true),
          reason: z.string().trim().min(3).max(500),
        }),
        z.object({ coachId: z.string().uuid(), suspended: z.literal(false) }),
      ])
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context as any);
    const { suspendSeller, restoreSeller } = await import("./seller-suspension.server");
    const admin = await adminClient();
    const ctx = context as unknown as { userId: string };
    return data.suspended
      ? suspendSeller(admin, data.coachId, data.reason, ctx.userId)
      : restoreSeller(admin, data.coachId);
  });

/** Overrides (or clears) a seller's identity result; the reason is required and recorded. */
export const adminOverrideCoachVerification = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) =>
    z
      .object({
        coachId: z.string().uuid(),
        status: z.enum(["passed", "failed"]).nullable(),
        reason: z.string().trim().min(3).max(500),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context as any);
    const { adminOverrideVerification } = await import("./coach-verification.server");
    const ctx = context as unknown as { userId: string };
    return adminOverrideVerification(
      await adminClient(),
      data.coachId,
      { status: data.status, reason: data.reason },
      ctx.userId,
    );
  });
