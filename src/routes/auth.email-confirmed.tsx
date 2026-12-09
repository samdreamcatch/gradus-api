import { useEffect, useRef, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Logo } from "@/components/logo";
import { safeNextPath } from "@/lib/auth-confirm-link";

export const Route = createFileRoute("/auth/email-confirmed")({
  ssr: false,
  component: EmailConfirmedPage,
  head: () => ({
    meta: [
      { title: "Confirm your email · Gradus" },
      { name: "robots", content: "noindex" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
});

type Outcome = "verifying" | "confirmed" | "failed";

/**
 * Where signup confirmation emails land (auth-confirm-link.ts,
 * `signupConfirmUrl`). It stays in Safari even with the app installed
 * (apple-app-site-association.ts), confirms the address with the one-time
 * code, then signs this browser straight back out: people finish signing up
 * in the app, which kept their details on the "check your email" step and
 * applies them at sign-in. Someone who signed up on the web can continue
 * there instead.
 */
function EmailConfirmedPage() {
  const [outcome, setOutcome] = useState<Outcome>("verifying");
  const [next, setNext] = useState("");
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const params = new URLSearchParams(window.location.search);
    const tokenHash = params.get("token_hash");
    setNext(safeNextPath(params.get("next")) ?? "");
    // The code must not survive in history, whatever happens next.
    window.history.replaceState(null, "", window.location.pathname);
    if (!tokenHash) {
      setOutcome("failed");
      return;
    }
    (async () => {
      const { error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: "email" });
      if (error) {
        setOutcome("failed");
        return;
      }
      // Confirmed. Don't leave a web session behind; the app signs in itself.
      await supabase.auth.signOut({ scope: "local" }).catch(() => {});
      setOutcome("confirmed");
    })().catch(() => setOutcome("failed"));
  }, []);

  return (
    <main className="min-h-screen bg-background text-foreground">
      <div className="mx-auto flex w-full max-w-md flex-col gap-6 px-4 py-12">
        <div>
          <Logo className="text-4xl" />
        </div>
        {outcome === "verifying" ? (
          <p className="text-muted-foreground" role="status">
            Confirming your email…
          </p>
        ) : outcome === "failed" ? (
          <section aria-labelledby="confirmed-heading" className="flex flex-col gap-3">
            <h1 id="confirmed-heading" className="text-2xl font-semibold">
              This link has expired or was already used
            </h1>
            <p>
              If you already confirmed, go back to the Gradus app and sign in. If not, sign up again
              with the same email and we&rsquo;ll send a new link.
            </p>
            <Button asChild variant="outline">
              <Link to="/login" search={{ redirect: "" }}>
                Sign in on the web
              </Link>
            </Button>
          </section>
        ) : (
          <section aria-labelledby="confirmed-heading" className="flex flex-col gap-3">
            <h1 id="confirmed-heading" className="text-2xl font-semibold">
              Your email is confirmed
            </h1>
            <p>Go back to the Gradus app and sign in with your email and password.</p>
            {/* The app's own scheme opens its sign-in screen; a same-site link would stay in Safari. */}
            <Button asChild>
              <a href="gradus://login">Open the Gradus app</a>
            </Button>
            <Button asChild variant="outline">
              <Link to="/login" search={{ redirect: next }}>
                Continue on the web
              </Link>
            </Button>
          </section>
        )}
      </div>
    </main>
  );
}
