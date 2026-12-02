import { createFileRoute, Outlet, redirect, isRedirect, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { AlertTriangle, CreditCard } from "lucide-react";
import { toast } from "sonner";
import { requireRole } from "@/lib/role-guard";
import { isCoachPaywallEnabled, isFoundingCoachWindowOpen } from "@/lib/paywall-flag";
import { coachProfileQueryOptions } from "@/hooks/use-coach-profile";
import { ConnectionCelebration } from "@/components/connection-celebration";
import { createCoachBillingPortalSession } from "@/lib/coach-checkout.functions";
import { getStripeEnvironment } from "@/lib/stripe-env";
import { Button } from "@/components/ui/button";
import { openExternal } from "@/lib/browser-actions";

const ENTITLED = new Set(["paid", "promo_free", "club_covered"]);

/** getStripeEnvironment throws when payments aren't configured — banners
 * should stay silent in that case rather than crash the coach layout. */
function currentStripeEnv(): "sandbox" | "live" | null {
  try {
    return getStripeEnvironment();
  } catch {
    return null;
  }
}

export const Route = createFileRoute("/_authenticated/coach")({
  beforeLoad: async ({ context, location }) => {
    await requireRole("coach", context.queryClient, context.user?.id);

    // Onboarding step & paywall itself are always reachable so the coach
    // can finish signup / see why access is blocked.
    const path = location.pathname;
    if (path.startsWith("/coach/onboarding") || path.startsWith("/coach/paywall")) {
      return;
    }

    let data;
    try {
      data = await context.queryClient.ensureQueryData(coachProfileQueryOptions);
    } catch (err) {
      // Re-throw redirects (e.g. auth) but swallow transient fetch failures so
      // downstream loaders can surface their own errors.
      if (isRedirect(err)) throw err;
      return;
    }
    if (!data.profile.onboardedAt) {
      throw redirect({ to: "/coach/onboarding" });
    }
    // Paywall kill-switch: while disabled, coaches are grandfathered as
    // Founding Coaches inside completeOnboarding + ensureProfile, so the
    // entitlement check is skipped entirely. Also skipped while the Founding
    // Coach window is open — every onboarded coach gets free access until
    // Dec 1, 2026, regardless of their stored entitlement.
    if (
      isCoachPaywallEnabled() &&
      !isFoundingCoachWindowOpen() &&
      !ENTITLED.has(data.profile.entitlement)
    ) {
      throw redirect({ to: "/coach/paywall" });
    }
  },
  component: CoachLayout,
});

function CoachLayout() {
  return (
    <>
      <PaymentIssueBanner />
      <TrialCardBanner />
      <Outlet />
      <ConnectionCelebration role="coach" />
    </>
  );
}

/**
 * Nudge for card-free trials (free-months codes and the founding trial start
 * with no card): with no payment method on file when the trial ends, Stripe
 * cancels the subscription. Founding coaches go back to the Founding plan;
 * everyone else lands on the paywall.
 */
function TrialCardBanner() {
  const { data, isLoading, error } = useQuery(coachProfileQueryOptions);
  const portal = useServerFn(createCoachBillingPortalSession);
  const [busy, setBusy] = useState(false);

  if (isLoading || error || !data) return null;
  if (!data.profile.trialNeedsCard) return null;
  // A sandbox subscription must never nag on the live app (and vice versa).
  if (data.profile.subscriptionEnvironment !== currentStripeEnv()) return null;

  const openPortal = async () => {
    setBusy(true);
    try {
      const res = await portal({
        data: {
          environment: getStripeEnvironment(),
          returnUrl: window.location.href,
        },
      });
      if ("error" in res) {
        toast.error(res.error);
        return;
      }
      void openExternal(res.url);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't open billing portal");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="w-full border-b border-divider bg-elevated px-4 py-2 text-sm text-text-secondary">
      <div className="mx-auto flex max-w-3xl items-center justify-between gap-3">
        <span className="flex items-center gap-2">
          <CreditCard className="size-4 shrink-0" />
          Add a card to keep your plan active when your free trial ends.
        </span>
        <Button size="sm" variant="secondary" onClick={() => void openPortal()} disabled={busy}>
          {busy ? "Opening…" : "Add a card"}
        </Button>
      </div>
    </div>
  );
}

/**
 * Sits above coach content when Stripe reports the subscription is past_due —
 * the coach still has access during Stripe's retry window, but their card
 * needs updating before those retries run out.
 */
function PaymentIssueBanner() {
  const navigate = useNavigate();
  const { data, isLoading, error } = useQuery(coachProfileQueryOptions);
  const portal = useServerFn(createCoachBillingPortalSession);
  const [busy, setBusy] = useState(false);

  if (isLoading || error || !data) return null;
  // Server-verified against Stripe; additionally scoped to this build's
  // Stripe environment so test-mode data can't warn on the live app.
  if (!data.profile.billingPastDue) return null;
  // Google Play's failed payment is fixed in Google Play, never the Stripe portal (Android PRD §6.8 B 7).
  if (data.profile.playPastDue) {
    return (
      <div className="w-full border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive">
        <div className="mx-auto flex max-w-3xl items-center gap-2">
          <AlertTriangle className="size-4 shrink-0" />
          Payment failed. Fix your payment method in Google Play (the Play Store app, your profile
          picture, then Payments &amp; subscriptions).
        </div>
      </div>
    );
  }
  // Apple's failed payment is fixed in the Apple Account, never the Stripe portal (PRD #70).
  if (data.profile.appStorePastDue) {
    return (
      <div className="w-full border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive">
        <div className="mx-auto flex max-w-3xl items-center gap-2">
          <AlertTriangle className="size-4 shrink-0" />
          Apple couldn&rsquo;t renew your plan. Update your payment method in your Apple Account
          (Settings on your iPhone, your name, then Payment).
        </div>
      </div>
    );
  }
  if (data.profile.subscriptionEnvironment !== currentStripeEnv()) return null;

  const openPortal = async () => {
    setBusy(true);
    try {
      const res = await portal({
        data: {
          environment: getStripeEnvironment(),
          returnUrl: window.location.href,
        },
      });
      if ("error" in res) {
        toast.error(res.error);
        return;
      }
      void openExternal(res.url);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't open billing portal");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="w-full border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive">
      <div className="mx-auto flex max-w-3xl items-center justify-between gap-3">
        <span className="flex items-center gap-2">
          <AlertTriangle className="size-4 shrink-0" />
          Your last payment failed. Update your card to keep coaching.
        </span>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" onClick={() => void openPortal()} disabled={busy}>
            {busy ? "Opening…" : "Update card"}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => navigate({ to: "/coach/settings" })}>
            Settings
          </Button>
        </div>
      </div>
    </div>
  );
}
