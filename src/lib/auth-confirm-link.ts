/**
 * Reset and email-change emails link to gradus.training itself (beta
 * feedback 2026-10-07: email links open the app). The backend's own link,
 * `…supabase.co/auth/v1/verify?token=<hash>&type=recovery&redirect_to=…`,
 * reached the site through a redirect, and iPhones open a link that arrives
 * by redirect in Safari, not the app. A `gradus://` redirect isn't possible
 * either: the backend's redirect allow-list takes only web addresses, and
 * any app could claim that scheme.
 *
 * So the email gets `https://gradus.training/auth/confirm?token_hash=<hash>&type=…`
 * built from the same one-time code. With the app installed it opens there
 * (a universal link, see apple-app-site-association.ts) and the app
 * exchanges the code; otherwise `/auth/confirm` does it in the browser.
 */
export const AUTH_CONFIRM_PATH = "/auth/confirm";

/** The email actions whose links become `/auth/confirm`. */
export const AUTH_CONFIRM_TYPES = ["recovery", "email_change"] as const;
export type AuthConfirmType = (typeof AUTH_CONFIRM_TYPES)[number];

export function isAuthConfirmType(value: unknown): value is AuthConfirmType {
  return typeof value === "string" && (AUTH_CONFIRM_TYPES as readonly string[]).includes(value);
}

/**
 * The gradus.training link for a backend verify URL, or the URL unchanged
 * when it isn't one this knows how to rewrite (another action type, or a
 * shape it doesn't recognize), so an email never loses its working link.
 */
export function authConfirmUrl(verifyUrl: string | undefined, siteUrl: string): string | undefined {
  if (!verifyUrl) return verifyUrl;
  let parsed: URL;
  try {
    parsed = new URL(verifyUrl);
  } catch {
    return verifyUrl;
  }
  if (!parsed.pathname.endsWith("/auth/v1/verify")) return verifyUrl;
  const tokenHash = parsed.searchParams.get("token");
  const type = parsed.searchParams.get("type");
  if (!tokenHash || !isAuthConfirmType(type)) return verifyUrl;
  const out = new URL(AUTH_CONFIRM_PATH, siteUrl);
  out.searchParams.set("token_hash", tokenHash);
  out.searchParams.set("type", type);
  return out.toString();
}

/**
 * Where signup confirmation emails land (security re-check 2026-11-21,
 * finding 2: email confirmation on). Deliberately NOT a path the app
 * claims: app builds already on phones only know reset and email-change
 * codes and would swallow a signup code on `/auth/confirm`. So the link
 * opens in Safari, the page confirms the address and sends the person back
 * to the app to sign in, where their signup details are waiting. A later
 * app build can claim this path once it exchanges the code itself.
 */
export const EMAIL_CONFIRMED_PATH = "/auth/email-confirmed";

/** The gradus.training link for a signup verify URL, or the URL unchanged otherwise. */
export function signupConfirmUrl(
  verifyUrl: string | undefined,
  siteUrl: string,
): string | undefined {
  if (!verifyUrl) return verifyUrl;
  let parsed: URL;
  try {
    parsed = new URL(verifyUrl);
  } catch {
    return verifyUrl;
  }
  if (!parsed.pathname.endsWith("/auth/v1/verify")) return verifyUrl;
  const tokenHash = parsed.searchParams.get("token");
  if (!tokenHash || parsed.searchParams.get("type") !== "signup") return verifyUrl;
  const out = new URL(EMAIL_CONFIRMED_PATH, siteUrl);
  out.searchParams.set("token_hash", tokenHash);
  // Where a web sign-up meant to land (its emailRedirectTo), kept as a path
  // so "Continue on the web" can go back there after sign-in.
  const next = sameSitePath(parsed.searchParams.get("redirect_to"), siteUrl);
  if (next) out.searchParams.set("next", next);
  return out.toString();
}

/** The path (with query) of `url` when it is on `siteUrl`'s host, else null. */
export function sameSitePath(url: string | null | undefined, siteUrl: string): string | null {
  if (!url) return null;
  try {
    const target = new URL(url, siteUrl);
    if (target.origin !== new URL(siteUrl).origin) return null;
    return safeNextPath(target.pathname + target.search);
  } catch {
    return null;
  }
}

/** A same-site path to continue to, or null: one leading slash, no scheme tricks. */
export function safeNextPath(path: string | null | undefined): string | null {
  if (!path || !path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return null;
  if (path.startsWith(EMAIL_CONFIRMED_PATH)) return null;
  return path.length <= 512 ? path : null;
}

/**
 * Where someone with no role yet goes after sign-in: back to their own
 * sign-up step when the confirmation link carried one (a parent's
 * /signup/parent/athletes, an adult athlete's /athlete/onboarding), else
 * null. Their role rows are written by that step, so without this they'd
 * land on the home page and never finish.
 */
export function noRoleContinuePath(redirect: string | null | undefined): string | null {
  const path = safeNextPath(redirect);
  if (!path) return null;
  return path.startsWith("/signup/") || /^\/athlete\/onboarding(?:[/?#]|$)/.test(path)
    ? path
    : null;
}
