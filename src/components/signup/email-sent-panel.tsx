import { Button } from "@/components/ui/button";

interface EmailSentPanelProps {
  email: string;
  /** Back to the form, to sign up with another address. */
  onUseDifferentEmail: () => void;
}

/**
 * Shown in place of a sign-up form once the confirmation email is on its way.
 * The form goes away so a second tap can't sign up again: a repeat sign-up
 * for the same address releases the account just made (newest sign-up wins,
 * unconfirmed-account.server.ts), so the link in the first email would stop
 * working, and the spent human check would fail the repeat anyway.
 */
export function EmailSentPanel({ email, onUseDifferentEmail }: EmailSentPanelProps) {
  return (
    <div className="space-y-4 text-center" role="status">
      <p className="text-base font-semibold text-text-primary">Check your email</p>
      <p className="text-sm text-text-secondary">
        We sent a confirmation link to{" "}
        <span className="font-medium text-text-primary">{email}</span>. Open it to finish creating
        your account, then sign in.
      </p>
      <Button type="button" variant="ghost" className="w-full" onClick={onUseDifferentEmail}>
        Use a different email
      </Button>
    </div>
  );
}
