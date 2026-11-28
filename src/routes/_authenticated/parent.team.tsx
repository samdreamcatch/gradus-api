import { useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { EmbeddedCheckoutProvider, EmbeddedCheckout } from "@stripe/react-stripe-js";
import { ArrowLeft, Check, CreditCard, Loader2, Users } from "lucide-react";
import { toast } from "sonner";

import { ParentBottomNav } from "@/components/parent/bottom-nav";
import { PaymentTestModeBanner } from "@/components/PaymentTestModeBanner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { getStripe, getStripeEnvironment } from "@/lib/stripe";
import {
  getTeamPlanStatus,
  startTeamCheckout,
  createParentBillingPortalSession,
} from "@/lib/parent-checkout.functions";
import { CoachVisibilitySection } from "@/components/parent/coach-visibility-toggles";
import { openExternal } from "@/lib/browser-actions";
import { getWebCheckoutState } from "@/lib/web-checkout.functions";
import { storeSubscribeLinks, storesSellingSentence } from "@/components/app-store-badges";

type Interval = "month" | "year";

const PRICE_MAP: Record<
  Interval,
  { priceId: "team_monthly" | "team_yearly"; monthlyEquivalent: number; billed: string }
> = {
  month: { priceId: "team_monthly", monthlyEquivalent: 15, billed: "$15/mo, billed monthly" },
  year: { priceId: "team_yearly", monthlyEquivalent: 13.5, billed: "$162/yr — save 10%" },
};

const FREE_FEATURES = [
  "One parent account",
  "Plans, goals, and practice log",
  "Message your athlete's coach",
  "Unlimited athletes",
];

const TEAM_FEATURES = [
  "Shared plans and goals",
  "Team-wide notifications",
  "Up to three guardians",
  "Connect your athlete's coaches",
];

export const Route = createFileRoute("/_authenticated/parent/team")({
  head: () => ({
    meta: [
      { title: "Team plan — Gradus" },
      {
        name: "description",
        content: "Add another parent or guardian to your athlete and manage your Gradus Team plan.",
      },
      { property: "og:title", content: "Team plan — Gradus" },
      {
        property: "og:description",
        content: "Add another parent or guardian to your athlete and manage your Gradus Team plan.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: ParentTeamPage,
});

function ParentTeamPage() {
  const fetchStatus = useServerFn(getTeamPlanStatus);
  const startCheckout = useServerFn(startTeamCheckout);
  const openPortal = useServerFn(createParentBillingPortalSession);

  const status = useQuery({ queryKey: ["team-plan-status"], queryFn: () => fetchStatus() });
  const webCheckoutStateFn = useServerFn(getWebCheckoutState);
  const webCheckoutState = useQuery({
    queryKey: ["web-checkout-state"],
    queryFn: () => webCheckoutStateFn(),
    staleTime: 5 * 60_000,
  });

  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [interval, setInterval] = useState<Interval>("month");
  const [busy, setBusy] = useState<string | null>(null);

  const options = useMemo(
    () => (clientSecret ? { fetchClientSecret: async () => clientSecret } : null),
    [clientSecret],
  );

  const handleUpgrade = async (priceId: "team_monthly" | "team_yearly") => {
    setBusy(priceId);
    try {
      const result = await startCheckout({
        data: {
          priceId,
          environment: getStripeEnvironment(),
          returnUrl: `${window.location.origin}/parent/settings?checkout=return`,
        },
      });
      if ("error" in result) throw new Error(result.error);
      setClientSecret(result.clientSecret);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't start checkout.");
    } finally {
      setBusy(null);
    }
  };

  const handlePortal = async () => {
    setBusy("portal");
    try {
      const result = await openPortal({
        data: {
          environment: getStripeEnvironment(),
          returnUrl: `${window.location.origin}/parent/team`,
        },
      });
      if ("error" in result) throw new Error(result.error);
      void openExternal(result.url);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't open billing.");
    } finally {
      setBusy(null);
    }
  };

  // Embedded checkout takes over the page.
  if (clientSecret && options) {
    return (
      <div className="min-h-dvh">
        <PaymentTestModeBanner />
        <div className="mx-auto max-w-2xl px-4 py-6">
          <button
            type="button"
            onClick={() => setClientSecret(null)}
            className="press mb-4 inline-flex items-center gap-1 text-sm text-text-secondary"
          >
            <ArrowLeft className="h-4 w-4" /> Back to plans
          </button>
          <div id="checkout" className="overflow-hidden rounded-2xl bg-card shadow-card">
            <EmbeddedCheckoutProvider stripe={getStripe()} options={options}>
              <EmbeddedCheckout />
            </EmbeddedCheckoutProvider>
          </div>
        </div>
      </div>
    );
  }

  if (status.isPending) {
    return (
      <div className="flex min-h-dvh items-center justify-center px-4 py-12">
        <div className="flex flex-col items-center text-center">
          <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-accent/15 text-accent-ink">
            <Loader2 className="h-6 w-6 animate-spin" />
          </div>
          <p className="font-display text-h3 text-text-primary">Loading your plan…</p>
        </div>
      </div>
    );
  }

  const planActive = status.data?.active ?? false;
  // Billed through Apple or Google Play (PRD #70; Android PRD §6.8): no plans to buy or billing to open here.
  const appStoreBilled = status.data?.appStoreBilled ?? false;
  const playBilled = (status.data?.playBilled ?? false) && !appStoreBilled;
  const storeBilled = appStoreBilled || playBilled;
  const price = PRICE_MAP[interval];
  // New plans are bought in the app(s) that sell (2026-11-27).
  const webCheckoutClosed = Boolean(webCheckoutState.data?.closed);
  const storesSelling = {
    apple: Boolean(webCheckoutState.data?.apple),
    play: Boolean(webCheckoutState.data?.play),
  };

  return (
    <>
      <PaymentTestModeBanner />
      <div className="mx-auto flex min-h-dvh max-w-2xl flex-col items-center px-4 pt-5 pb-28">
        <Link
          to="/parent/settings"
          className="press mb-3 self-start inline-flex items-center gap-1 text-sm text-text-secondary"
        >
          <ArrowLeft className="h-4 w-4" /> {planActive ? "Back to settings" : "Not now"}
        </Link>

        <div className="mb-3 flex h-9 w-9 items-center justify-center rounded-full bg-accent/15 text-accent-ink">
          <Users className="h-5 w-5" />
        </div>
        <h1 className="text-center font-display text-h2 text-text-primary">
          {planActive ? "Manage your plan" : "Add your Team"}
        </h1>
        <p className="mt-1.5 max-w-md text-center text-sm text-text-secondary">
          {planActive
            ? "Invite guardians, or change your billing."
            : "Add up to three guardians per athlete and give coaches visibility into plans assigned to shared athletes"}
        </p>

        {planActive && (
          <div className="mt-4 w-full rounded-xl border border-accent/40 bg-accent/10 px-3 py-2 text-center text-sm">
            <span className="text-text-secondary">Current plan: </span>
            <span className="font-semibold text-text-primary">
              Team{status.data?.status ? ` — ${status.data.status}` : ""}
            </span>
          </div>
        )}

        {appStoreBilled && (
          <p className="mt-5 w-full rounded-xl border border-divider bg-card px-4 py-3 text-center text-sm text-text-secondary">
            Your Team plan is billed through Apple. To change or cancel it, open Settings on your
            iPhone, tap your name, then Subscriptions.
          </p>
        )}
        {playBilled && (
          <p className="mt-5 w-full rounded-xl border border-divider bg-card px-4 py-3 text-center text-sm text-text-secondary">
            Your Team plan is billed through Google Play. To change or cancel it, open the Play
            Store app, tap your profile picture, then Payments &amp; subscriptions, then
            Subscriptions.
          </p>
        )}

        {/* Plan cards: nothing to buy or manage here for a store-billed plan. */}
        <div className={cn("mt-5 flex w-full flex-col gap-3", storeBilled && "hidden")}>
          {/* Single parent */}
          <div
            className={cn(
              "flex flex-col rounded-2xl border p-3 shadow-card sm:p-4",
              planActive ? "border-divider bg-card" : "border-accent bg-accent/5",
            )}
          >
            <div className="flex items-baseline justify-between gap-1">
              <h2 className="font-display text-lg text-text-primary sm:text-h3">
                One parent or guardian
              </h2>
              {!planActive && (
                <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-accent-ink sm:text-[10px] sm:tracking-widest">
                  CURRENT
                </span>
              )}
            </div>

            <div className="mt-2">
              <div className="flex items-baseline gap-1">
                <span className="font-display text-2xl text-text-primary sm:text-4xl">Free</span>
              </div>
            </div>

            <ul className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-text-secondary sm:text-xs">
              {FREE_FEATURES.map((f) => (
                <li key={f} className="flex items-start gap-1.5">
                  <Check className="mt-0.5 h-3 w-3 shrink-0 text-accent-ink sm:h-3.5 sm:w-3.5" />
                  <span>{f}</span>
                </li>
              ))}
            </ul>

            {!planActive && (
              <div className="mt-4 inline-flex items-center justify-center gap-1 rounded-md border border-divider bg-elevated px-3 py-2 text-xs font-semibold text-text-primary sm:text-sm">
                <Check className="h-4 w-4 text-accent-ink" /> Current plan
              </div>
            )}
          </div>

          {/* Team */}
          <div
            className={cn(
              "flex flex-col rounded-2xl border p-3 shadow-card sm:p-4",
              planActive ? "border-accent bg-accent/5" : "border-accent/60 bg-card",
            )}
          >
            <div className="flex items-baseline justify-between gap-1">
              <h2 className="font-display text-lg text-text-primary sm:text-h3">Team</h2>
              <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-accent-ink sm:text-[10px] sm:tracking-widest">
                {planActive ? "CURRENT" : "RECOMMENDED"}
              </span>
            </div>

            <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <div>
                <div className="flex items-baseline gap-1">
                  <span className="font-display text-2xl text-text-primary tabular-nums sm:text-4xl">
                    ${price.monthlyEquivalent}
                  </span>
                  <span className="text-xs text-text-secondary sm:text-sm">/ mo</span>
                </div>
                <p className="mt-0.5 text-[11px] text-text-tertiary sm:text-xs">{price.billed}</p>
              </div>

              {!planActive && (
                <div className="inline-flex shrink-0 rounded-full border border-divider bg-elevated p-0.5 text-xs">
                  {(["month", "year"] as const).map((iv) => (
                    <button
                      key={iv}
                      type="button"
                      onClick={() => setInterval(iv)}
                      className={cn(
                        "press-soft whitespace-nowrap rounded-full px-2.5 py-1",
                        interval === iv
                          ? "bg-popover text-text-primary shadow-sm"
                          : "text-text-secondary",
                      )}
                    >
                      {iv === "month" ? "Monthly" : "Yearly"}
                      {iv === "year" && (
                        <span className="ml-1 text-[10px] text-accent-ink">−10%</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <ul className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-text-secondary sm:text-xs">
              {TEAM_FEATURES.map((f) => (
                <li key={f} className="flex items-start gap-1.5">
                  <Check className="mt-0.5 h-3 w-3 shrink-0 text-accent-ink sm:h-3.5 sm:w-3.5" />
                  <span>{f}</span>
                </li>
              ))}
            </ul>

            {planActive ? (
              <Button
                type="button"
                variant="secondary"
                className="mt-4 w-full text-xs sm:text-sm"
                disabled={busy === "portal"}
                onClick={() => void handlePortal()}
              >
                <CreditCard className="h-4 w-4" />
                <span className="ml-1">{busy === "portal" ? "Opening…" : "Manage billing"}</span>
              </Button>
            ) : webCheckoutClosed ? (
              <>
                {storeSubscribeLinks(storesSelling).map((l) => (
                  <Button key={l.href} asChild className="mt-4 w-full text-xs sm:text-sm">
                    <a href={l.href} target="_blank" rel="noopener noreferrer">
                      {l.label}
                    </a>
                  </Button>
                ))}
                <p className="mt-2 text-center text-[11px] text-text-tertiary">
                  {storesSellingSentence(storesSelling, "Team is")}
                </p>
              </>
            ) : (
              <>
                <Button
                  type="button"
                  className="mt-4 w-full text-xs sm:text-sm"
                  disabled={busy === price.priceId}
                  onClick={() => void handleUpgrade(price.priceId)}
                >
                  {busy === price.priceId ? "Starting…" : "Continue"}
                </Button>
                <p className="mt-2 text-center text-[11px] text-text-tertiary">Cancel anytime</p>
              </>
            )}
          </div>
        </div>

        <CoachVisibilitySection planActive={planActive} />
      </div>
      <ParentBottomNav />
    </>
  );
}
