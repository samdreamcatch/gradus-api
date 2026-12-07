import { useEffect, useState, type FormEvent } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { lovable } from "@/integrations/lovable";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import { Logo } from "@/components/logo";
import { SportsPoster } from "@/components/ui/sports-poster";
import { TurnstileWidget } from "@/components/auth/turnstile";
import { claimParentInvite, getParentByInviteCode } from "@/lib/parent-signup.functions";
import {
  claimAdultAthleteInvite,
  getAdultAthleteByInviteCode,
} from "@/lib/adult-athlete-invite.functions";
import { verifyTurnstileToken } from "@/lib/turnstile.functions";
import {
  CURRENT_TERMS_VERSION,
  stashPendingTermsAccept,
  clearPendingTermsAccept,
} from "@/lib/terms";
import { savePendingPromoCode, clearPendingPromoCode } from "@/lib/pending-promo-code";
import { isCoachPaywallEnabled } from "@/lib/paywall-flag";
import { BoardReturnLink } from "@/components/board/board-return-link";
import { EmailSentPanel } from "@/components/signup/email-sent-panel";
import { prepareEmailSignup } from "@/lib/signup-prepare.functions";

const PENDING_INVITE_KEY = "gradus.pendingParentInvite";

const searchSchema = z.object({
  invite: z
    .string()
    .trim()
    .toUpperCase()
    .length(8)
    .regex(/^[A-Z2-9]+$/)
    .optional(),
  promo: z.string().trim().toUpperCase().max(32).optional(),
});

export const Route = createFileRoute("/signup/coach")({
  validateSearch: (s) => searchSchema.parse(s),
  beforeLoad: async ({ search }) => {
    const { data } = await supabase.auth.getSession();
    if (data.session && !search.invite) {
      // no-op; navigation handled in component
    }
  },
  component: CoachSignupPage,
});

type PendingAction = "email" | "google";

function CoachSignupPage() {
  const { invite, promo } = Route.useSearch();
  const navigate = useNavigate();
  const firstCoachDestination = isCoachPaywallEnabled() ? "/coach/paywall" : "/coach";
  const signupReturnSearch = new URLSearchParams({
    ...(invite ? { invite } : {}),
    ...(promo ? { promo } : {}),
  }).toString();
  const signupReturnPath = `/signup/coach${signupReturnSearch ? `?${signupReturnSearch}` : ""}`;
  const lookupParent = useServerFn(getParentByInviteCode);
  const lookupAdultAthlete = useServerFn(getAdultAthleteByInviteCode);
  const claim = useServerFn(claimParentInvite);
  const claimAdultAthlete = useServerFn(claimAdultAthleteInvite);
  const verifyCaptcha = useServerFn(verifyTurnstileToken);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const [captchaKey, setCaptchaKey] = useState(0);
  const [captchaOpen, setCaptchaOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Set once the confirmation email is sent: the form is swapped out so it
  // can't be submitted again (EmailSentPanel says why).
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [showAgreeHint, setShowAgreeHint] = useState(false);

  // Stash the URL-provided invite immediately so a signed-in user's auto-claim
  // effect below (and coach onboarding's post-complete claim) can pick it up.
  useEffect(() => {
    if (invite) {
      try {
        localStorage.setItem(PENDING_INVITE_KEY, invite);
      } catch {
        /* ignore */
      }
    }
  }, [invite]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data } = await supabase.auth.getSession();
      if (!data.session) return;
      if (!invite) {
        navigate({ to: firstCoachDestination, replace: true });
        return;
      }
      // Try parent invite first; fall back to adult-athlete invite.
      try {
        try {
          await claim({ data: { code: invite, autoAckCoach: true } });
          if (!cancelled) toast.success("Linked to the parent's account");
        } catch (parentErr) {
          try {
            await claimAdultAthlete({ data: { code: invite, autoAckCoach: true } });
            if (!cancelled) toast.success("Linked to the athlete's account");
          } catch {
            throw parentErr;
          }
        }
        try {
          localStorage.removeItem(PENDING_INVITE_KEY);
        } catch {
          /* ignore */
        }
      } catch (e) {
        if (!cancelled) toast.error(e instanceof Error ? e.message : "Couldn't claim invite");
      } finally {
        if (!cancelled) navigate({ to: firstCoachDestination, replace: true });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [invite, claim, claimAdultAthlete, firstCoachDestination, navigate]);

  const { data: parent } = useQuery({
    queryKey: ["parent-by-invite-code", invite ?? null],
    queryFn: () => lookupParent({ data: { code: invite! } }),
    enabled: !!invite,
    retry: false,
  });

  const { data: adultAthlete } = useQuery({
    queryKey: ["adult-athlete-by-invite-code", invite ?? null],
    queryFn: () => lookupAdultAthlete({ data: { code: invite! } }),
    enabled: !!invite && !parent,
    retry: false,
  });

  const stashPendingAccept = () => {
    stashPendingTermsAccept();
    if (promo) savePendingPromoCode(promo);
    // The URL-invite is already stashed by the effect above.
  };

  const clearPendingAccept = () => {
    clearPendingTermsAccept();
    clearPendingPromoCode();
  };

  const resetCaptcha = () => {
    setCaptchaToken(null);
    setCaptchaKey((k) => k + 1);
  };

  const doEmailSignup = async (verifiedCaptchaToken: string) => {
    setLoading(true);
    try {
      stashPendingAccept();
      // Newest sign-up wins over an unconfirmed account squatting on this email.
      await prepareEmailSignup({ data: { email } }).catch(() => {});
      const { data: signUpData, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          emailRedirectTo: `${window.location.origin}${signupReturnPath}`,
          captchaToken: verifiedCaptchaToken,
        },
      });
      if (error) throw error;
      // If email confirmation is required, no session exists yet.
      if (!signUpData.session) {
        setSentTo(email);
        resetCaptcha();
        return;
      }
      // Wait for the auth client to fully hydrate the session before
      // navigating into `_authenticated`. Its `beforeLoad` calls
      // `supabase.auth.getUser()` — navigating before the session is
      // ready causes an immediate redirect to /login and a blank flash.
      for (let i = 0; i < 20; i += 1) {
        const { data } = await supabase.auth.getUser();
        if (data.user) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      navigate({ to: firstCoachDestination, replace: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
      resetCaptcha();
    } finally {
      setLoading(false);
    }
  };

  const doGoogleSignup = async (verifiedCaptchaToken: string) => {
    setLoading(true);
    try {
      await verifyCaptcha({ data: { token: verifiedCaptchaToken } });
      stashPendingAccept();
      const result = await lovable.auth.signInWithOAuth("google", {
        redirect_uri: `${window.location.origin}${signupReturnPath}`,
      });
      if (result.error) throw result.error;
      if (!result.redirected) navigate({ to: firstCoachDestination, replace: true });
    } catch (e) {
      // OAuth cancelled / popup blocked / provider error — clear any stash
      // so it can't cross-apply to another account signed in later.
      clearPendingAccept();
      setError(e instanceof Error ? e.message : "Google sign-in failed");
      resetCaptcha();
      setLoading(false);
    }
  };

  const runPending = async (action: PendingAction, token: string) => {
    if (action === "email") await doEmailSignup(token);
    else await doGoogleSignup(token);
  };

  const handleEmailSubmit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!agreed) {
      setShowAgreeHint(true);
      return;
    }
    if (captchaToken) {
      void doEmailSignup(captchaToken);
      return;
    }
    setPendingAction("email");
    setCaptchaOpen(true);
  };

  const handleGoogle = () => {
    setError(null);
    if (!agreed) {
      setShowAgreeHint(true);
      return;
    }
    if (captchaToken) {
      void doGoogleSignup(captchaToken);
      return;
    }
    setPendingAction("google");
    setCaptchaOpen(true);
  };

  const handleCaptchaVerified = (token: string) => {
    setCaptchaToken(token);
    setCaptchaOpen(false);
    const action = pendingAction;
    setPendingAction(null);
    if (action) void runPending(action, token);
  };

  const parentName = parent ? `${parent.firstName} ${parent.lastName}`.trim() : null;
  const adultAthleteName = adultAthlete
    ? `${adultAthlete.firstName} ${adultAthlete.lastName}`.trim()
    : null;

  return (
    <div className="relative flex min-h-dvh items-center justify-center overflow-hidden px-4 py-12">
      <SportsPoster fill opacity={0.08} />
      <div className="relative w-full max-w-md rounded-2xl bg-card p-8 shadow-card">
        <BoardReturnLink />
        <div className="mb-8 text-center">
          <p className="text-xs font-bold uppercase tracking-widest text-accent-ink">Welcome to</p>
          <h1 className="mt-2">
            <Logo className="text-6xl" />
          </h1>
          <p className="mt-4 text-sm text-text-secondary">Create your coach account</p>
        </div>

        {invite && (parentName || adultAthleteName) && (
          <div className="mb-6 rounded-xl border border-accent/40 bg-accent/10 px-4 py-3 text-sm">
            <p className="font-semibold text-text-primary">
              {parentName
                ? `You're connecting with ${parentName} and their athlete`
                : `You're connecting with ${adultAthleteName}`}
            </p>
          </div>
        )}

        {sentTo ? (
          <EmailSentPanel
            email={sentTo}
            onUseDifferentEmail={() => {
              // Cleared, so tapping Continue again can't re-send to the
              // same address and release the account just made.
              setSentTo(null);
              setEmail("");
              setPassword("");
              setError(null);
            }}
          />
        ) : (
          <>
            {/* Shared ToS gate — visible above both signup paths. */}
            <div className="mb-6">
              <label className="flex cursor-pointer items-start gap-2.5 text-sm text-text-secondary">
                <Checkbox
                  checked={agreed}
                  onCheckedChange={(v) => {
                    setAgreed(v === true);
                    if (v === true) setShowAgreeHint(false);
                  }}
                  className="mt-0.5"
                  aria-label="Agree to Terms of Service and Privacy Policy"
                />
                <span>
                  I agree to the{" "}
                  <Link
                    to="/terms"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium text-accent-ink underline underline-offset-2"
                    onClick={(e) => e.stopPropagation()}
                  >
                    Gradus Terms of Service
                  </Link>{" "}
                  (v{CURRENT_TERMS_VERSION}) and{" "}
                  <Link
                    to="/privacy"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium text-accent-ink underline underline-offset-2"
                    onClick={(e) => e.stopPropagation()}
                  >
                    Privacy Policy
                  </Link>
                  .
                </span>
              </label>
              {showAgreeHint && !agreed && (
                <p className="mt-2 pl-7 text-sm text-destructive">
                  Please accept the Terms to continue.
                </p>
              )}
            </div>

            <Separator className="mb-6" />

            <form onSubmit={handleEmailSubmit} className="space-y-4" autoComplete="on">
              <div className="space-y-2">
                <Label htmlFor="email">Email</Label>
                <Input
                  id="email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  inputMode="email"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="password">Password</Label>
                <Input
                  id="password"
                  name="new-password"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              </div>

              {error && <p className="text-sm text-destructive">{error}</p>}

              <Button type="submit" className="w-full" disabled={loading}>
                {loading ? "Creating account..." : "Continue"}
              </Button>
            </form>

            <div className="my-6 flex items-center gap-3 text-xs uppercase tracking-wider text-text-tertiary">
              <div className="h-px flex-1 bg-divider" />
              or
              <div className="h-px flex-1 bg-divider" />
            </div>

            <Button
              type="button"
              variant="outline"
              className="w-full"
              onClick={handleGoogle}
              disabled={loading}
            >
              Continue with Google
            </Button>
          </>
        )}

        <Dialog
          open={captchaOpen}
          onOpenChange={(open) => {
            setCaptchaOpen(open);
            if (!open) setPendingAction(null);
          }}
        >
          <DialogContent className="max-w-sm">
            <DialogHeader>
              <DialogTitle>One last check</DialogTitle>
              <DialogDescription>Verifying you're a human.</DialogDescription>
            </DialogHeader>
            <TurnstileWidget
              resetKey={captchaKey}
              onVerify={handleCaptchaVerified}
              onExpire={() => setCaptchaToken(null)}
              onError={() => setCaptchaToken(null)}
            />
          </DialogContent>
        </Dialog>

        <p className="mt-6 text-center text-sm text-text-secondary">
          Wrong role?{" "}
          <Link to="/" className="font-semibold text-accent-ink underline-offset-4 hover:underline">
            Go back
          </Link>
        </p>
      </div>
    </div>
  );
}
