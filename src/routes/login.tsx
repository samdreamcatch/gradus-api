import { useEffect, useState, type FormEvent } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { supabase } from "@/integrations/supabase/client";
import { lovable } from "@/integrations/lovable";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Logo } from "@/components/logo";
import { SportsPoster } from "@/components/ui/sports-poster";
import { TurnstileWidget } from "@/components/auth/turnstile";
import { useAuthReady } from "@/hooks/use-auth-ready";
import { resolveAthleteLogin } from "@/lib/athlete-signup.functions";
import { verifyTurnstileToken } from "@/lib/turnstile.functions";
import { clearPendingTermsAccept } from "@/lib/terms";
import { clearPendingPromoCode } from "@/lib/pending-promo-code";
import { BoardReturnLink } from "@/components/board/board-return-link";
import { noRoleContinuePath } from "@/lib/auth-confirm-link";

export const Route = createFileRoute("/login")({
  validateSearch: (s: Record<string, unknown>): { redirect?: string } => {
    const raw = typeof s.redirect === "string" ? s.redirect : "";
    const isSafe = raw.startsWith("/") && !raw.startsWith("//") && !raw.startsWith("/login");
    return { redirect: isSafe ? raw : "" };
  },
  component: LoginPage,
});

function LoginPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const { user, isReady } = useAuthReady();
  const [identifier, setIdentifier] = useState("");
  const resolveLogin = useServerFn(resolveAthleteLogin);
  const verifyCaptcha = useServerFn(verifyTurnstileToken);
  const [password, setPassword] = useState("");
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const [captchaKey, setCaptchaKey] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [hasInteracted, setHasInteracted] = useState(false);

  // Surface OAuth callback errors that come back in the URL hash
  // (e.g. #error=invalid_request&error_description=...). Without this the
  // provider bounces the user to /login and the failure is invisible.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const hash = window.location.hash;
    if (!hash || !hash.includes("error")) return;
    const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
    const err = params.get("error");
    if (!err) return;
    const desc = params.get("error_description") || err;
    setError(`Google sign-in failed: ${decodeURIComponent(desc).replace(/\+/g, " ")}`);
    // Strip the hash so a refresh doesn't re-show the toast.
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }, []);

  const resetCaptcha = () => {
    setCaptchaToken(null);
    setCaptchaKey((k) => k + 1);
  };

  const detectRole = async (userId: string) => {
    const [admin, coach, parent, athlete] = await Promise.all([
      supabase
        .from("user_roles")
        .select("role")
        .eq("user_id", userId)
        .eq("role", "admin")
        .maybeSingle(),
      supabase
        .from("coach_profiles")
        .select("id, onboarded_at")
        .eq("user_id", userId)
        .maybeSingle(),
      supabase.from("parent_profiles").select("id").eq("user_id", userId).maybeSingle(),
      supabase.from("athletes").select("id").eq("user_id", userId).limit(1).maybeSingle(),
    ]);

    if (admin.error) throw admin.error;
    if (coach.error) throw coach.error;
    if (parent.error) throw parent.error;
    if (athlete.error) throw athlete.error;

    if (admin.data) return "admin" as const;
    // Coach wins over parent/athlete — a coach signing in should always land
    // in the coach area, even if their coach_profiles row is pre-onboarding
    // (CoachHome routes them to /coach/onboarding if onboarded_at is null).
    if (coach.data) return "coach" as const;
    if (parent.data) return "parent" as const;
    if (athlete.data) return "athlete" as const;
    return null;
  };

  const roleHome = (role: string | null) => {
    if (role === "admin") return "/admin" as const;
    if (role === "parent") return "/parent/plans" as const;
    if (role === "coach") return "/coach/roster" as const;
    if (role === "athlete") return "/athlete/plans" as const;
    return "/" as const;
  };

  const rolePrefix = (role: string | null) => {
    if (role === "admin") return "/admin";
    if (role === "parent") return "/parent";
    if (role === "coach") return "/coach";
    if (role === "athlete") return "/athlete";
    return null;
  };

  const routeForRole = (role: string | null) => {
    const prefix = rolePrefix(role);
    // search.redirect may include a query string (e.g. lovable preview's
    // __lovable_sha / __lovable_load_id). TanStack's navigate({ to }) treats
    // the entire string as a path, so a redirect like "/parent/plans?x=1"
    // won't match any route and renders blank. Fall back to a full-page
    // navigation in that case.
    const redirectTo = search.redirect ?? "";
    // A confirmation link can send someone back to their own sign-up step
    // (/signup/parent/..., /signup/coach...), so that prefix counts too.
    if (prefix && (redirectTo.startsWith(prefix) || redirectTo.startsWith(`/signup${prefix}`))) {
      if (redirectTo.includes("?") || redirectTo.includes("#")) {
        window.location.assign(redirectTo);
      } else {
        navigate({ to: redirectTo });
      }
    } else if (!role && noRoleContinuePath(redirectTo)) {
      // Confirmed but not set up yet: finish the sign-up step they started.
      window.location.assign(noRoleContinuePath(redirectTo)!);
    } else {
      navigate({ to: roleHome(role) });
    }
  };

  // If the session resolves and the user is already signed in, route them
  // away from /login. Done in an effect (not beforeLoad) so we don't
  // redirect during the brief hydration window.
  useEffect(() => {
    if (!isReady || !user || hasInteracted || loading) return;
    detectRole(user.id)
      .then((role) => routeForRole(role))
      .catch(() => navigate({ to: "/" }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasInteracted, isReady, loading, search.redirect, navigate, user]);

  const routeByRole = async (userId: string) => {
    try {
      const role = await detectRole(userId);
      routeForRole(role);
    } catch {
      navigate({ to: "/" });
    }
  };

  const handleEmail = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!captchaToken) {
      setError("Please complete the human check first.");
      return;
    }
    setLoading(true);
    try {
      const raw = identifier.trim();
      let email = raw;
      if (!raw.includes("@")) {
        const resolved = await resolveLogin({
          data: { username: raw.toLowerCase() },
        });
        email = resolved.email;
      } else {
        email = raw.toLowerCase();
      }
      const { data, error } = await supabase.auth.signInWithPassword({
        email,
        password,
        options: { captchaToken },
      });
      if (error) throw error;
      if (!data.user?.id) throw new Error("Sign-in succeeded but no user was returned.");
      await routeByRole(data.user.id);
    } catch (e) {
      // A banned account (suspended by an admin): Supabase Auth's `user_banned`
      // (BLOCKED_MESSAGE in src/lib/seller-suspension.server.ts).
      const banned =
        (e as { code?: string } | null)?.code === "user_banned" ||
        (e instanceof Error && /user is banned/i.test(e.message));
      setError(
        banned
          ? "You are blocked by admin."
          : e instanceof Error
            ? e.message
            : "Something went wrong",
      );
      resetCaptcha();
    } finally {
      setLoading(false);
    }
  };

  const handleGoogle = async () => {
    setError(null);
    if (!captchaToken) {
      setError("Please complete the human check first.");
      return;
    }
    setLoading(true);
    try {
      await verifyCaptcha({ data: { token: captchaToken } });
      const result = await lovable.auth.signInWithOAuth("google", {
        redirect_uri: window.location.origin + (search.redirect || "/"),
      });
      if (result.error) throw result.error;
      if (!result.redirected) {
        const { data } = await supabase.auth.getUser();
        if (data.user?.id) await routeByRole(data.user.id);
      }
    } catch (e) {
      // Clear any lingering pending-accept stash from an earlier signup
      // attempt so it can't cross-apply to this session.
      clearPendingTermsAccept();
      clearPendingPromoCode();
      setError(e instanceof Error ? e.message : "Google sign-in failed");
      resetCaptcha();
      setLoading(false);
    }
  };

  return (
    <div className="relative flex min-h-dvh items-center justify-center overflow-hidden px-4 py-12">
      <SportsPoster fill opacity={0.08} />
      <div className="relative w-full max-w-md rounded-2xl bg-card p-8 shadow-card">
        <BoardReturnLink />
        <div className="mb-8 text-center">
          <p className="text-xs font-bold uppercase tracking-widest text-accent-ink">
            Welcome back to
          </p>
          <h1 className="mt-2">
            <Logo className="text-6xl" />
          </h1>
          <p className="mt-4 text-sm text-text-secondary">Sign in to your account</p>
        </div>

        <div className="mb-4">
          <TurnstileWidget
            resetKey={captchaKey}
            onVerify={(t) => setCaptchaToken(t)}
            onExpire={() => setCaptchaToken(null)}
            onError={() => setCaptchaToken(null)}
          />
        </div>

        <Button
          type="button"
          variant="outline"
          className="w-full"
          onClick={handleGoogle}
          disabled={loading || !captchaToken}
        >
          Continue with Google
        </Button>

        <div className="my-6 flex items-center gap-3 text-xs uppercase tracking-wider text-text-tertiary">
          <div className="h-px flex-1 bg-divider" />
          or
          <div className="h-px flex-1 bg-divider" />
        </div>

        <form onSubmit={handleEmail} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="identifier">Email or username</Label>
            <Input
              id="identifier"
              type="text"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              value={identifier}
              onChange={(e) => {
                setHasInteracted(true);
                setIdentifier(e.target.value);
              }}
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="password">Password</Label>
            <Input
              id="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => {
                setHasInteracted(true);
                setPassword(e.target.value);
              }}
              required
            />
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <Button type="submit" className="w-full" disabled={loading || !captchaToken}>
            {loading ? "..." : "Sign in"}
          </Button>
        </form>

        <p className="mt-6 text-center text-sm text-text-secondary">
          <Link
            to="/forgot-password"
            className="font-semibold text-accent-ink underline-offset-4 hover:underline"
          >
            Forgot password?
          </Link>
        </p>
        <p className="mt-2 text-center text-sm text-text-secondary">
          Need an account?{" "}
          <Link to="/" className="font-semibold text-accent-ink underline-offset-4 hover:underline">
            Sign up
          </Link>
        </p>
      </div>
    </div>
  );
}
