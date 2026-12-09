import { useEffect, useState, type FormEvent } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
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
import { verifyTurnstileToken } from "@/lib/turnstile.functions";
import {
  CURRENT_TERMS_VERSION,
  stashPendingTermsAccept,
  clearPendingTermsAccept,
} from "@/lib/terms";
import { savePendingPromoCode, clearPendingPromoCode } from "@/lib/pending-promo-code";

import { z } from "zod";
import { PENDING_COACH_INVITE_KEY } from "@/routes/i.$code";
import { EmailSentPanel } from "@/components/signup/email-sent-panel";
import { prepareEmailSignup } from "@/lib/signup-prepare.functions";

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

export const Route = createFileRoute("/signup/athlete/adult")({
  validateSearch: (s) => searchSchema.parse(s),
  component: AdultAthleteSignupPage,
});

type PendingAction = "email" | "google";

/**
 * Self-serve signup for adult (18+) athletes. Name, date-of-birth, and any
 * coach-invite / promo code are collected on the first onboarding step
 * (`/athlete/onboarding`). The DB trigger `enforce_adult_self_managed` is the
 * authoritative age gate.
 */
function AdultAthleteSignupPage() {
  const navigate = useNavigate();
  const verifyCaptcha = useServerFn(verifyTurnstileToken);
  const { invite, promo } = Route.useSearch();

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
  const [isAuthed, setIsAuthed] = useState(false);
  const [showAgreeHint, setShowAgreeHint] = useState(false);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setIsAuthed(!!data.session));
  }, []);

  // Stash a coach invite from `/i/CODE` so athlete onboarding's coach step
  // prefills + auto-previews it after signup completes.
  useEffect(() => {
    if (!invite) return;
    try {
      localStorage.setItem(PENDING_COACH_INVITE_KEY, invite);
    } catch {
      /* ignore */
    }
  }, [invite]);

  const resetCaptcha = () => {
    setCaptchaToken(null);
    setCaptchaKey((k) => k + 1);
  };

  const stashPending = () => {
    stashPendingTermsAccept();
    if (promo) savePendingPromoCode(promo);
    if (invite) {
      try {
        localStorage.setItem(PENDING_COACH_INVITE_KEY, invite);
      } catch {
        /* ignore */
      }
    }
  };

  const clearPending = () => {
    clearPendingTermsAccept();
    clearPendingPromoCode();
  };

  /** True once signed in; false when the new account must confirm its email first. */
  const ensureAuthed = async (verifiedCaptchaToken: string | null): Promise<boolean> => {
    const { data: sessionData } = await supabase.auth.getSession();
    if (sessionData.session) return true;
    if (!verifiedCaptchaToken) throw new Error("Please complete the human check first.");
    // Newest sign-up wins over an unconfirmed account squatting on this email.
    await prepareEmailSignup({ data: { email } }).catch(() => {});
    const { data: signUp, error: signUpErr } = await supabase.auth.signUp({
      email,
      password,
      options: {
        emailRedirectTo: window.location.origin + "/athlete/onboarding",
        captchaToken: verifiedCaptchaToken,
      },
    });
    if (signUpErr) throw signUpErr;
    // Email confirmation is on: no session until the link is opened. (A second
    // sign-in call here would reuse the one-time human-check token and fail.)
    if (!signUp.session) {
      setSentTo(email);
      resetCaptcha();
      return false;
    }
    return true;
  };

  const doEmailSignup = async (verifiedCaptchaToken: string | null) => {
    setLoading(true);
    try {
      stashPending();
      if (!(await ensureAuthed(verifiedCaptchaToken))) return;
      navigate({ to: "/athlete/onboarding" });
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
      stashPending();
      const result = await lovable.auth.signInWithOAuth("google", {
        redirect_uri: window.location.origin + "/athlete/onboarding",
      });
      if (result.error) throw result.error;
      if (!result.redirected) navigate({ to: "/athlete/onboarding" });
    } catch (e) {
      clearPending();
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
    if (isAuthed) {
      void doEmailSignup(null);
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

  return (
    <div className="relative flex min-h-dvh items-center justify-center overflow-hidden px-4 py-12">
      <SportsPoster fill opacity={0.08} />
      <div className="relative w-full max-w-md rounded-2xl bg-card p-8 shadow-card">
        <div className="mb-8 text-center">
          <p className="text-xs font-bold uppercase tracking-widest text-accent-ink">Welcome to</p>
          <h1 className="mt-2">
            <Logo className="text-6xl" />
          </h1>
          <p className="mt-4 text-sm text-text-secondary">
            {isAuthed ? "Finish setting up your athlete profile" : "Create your athlete account"}
          </p>
        </div>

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
              {!isAuthed && (
                <>
                  <div className="space-y-2">
                    <Label htmlFor="email">Email</Label>
                    <Input
                      id="email"
                      name="email"
                      type="email"
                      inputMode="email"
                      autoComplete="email"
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
                </>
              )}

              {error && <p className="text-sm text-destructive">{error}</p>}

              <Button type="submit" className="w-full" disabled={loading}>
                {loading ? "Creating account..." : "Continue"}
              </Button>
            </form>

            {!isAuthed && (
              <>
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
      </div>
    </div>
  );
}
