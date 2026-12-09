/**
 * A coach's invite code a parent arrived with (`/signup/parent?invite=CODE`),
 * kept until `/signup/parent/athletes` reads it.
 *
 * Email sign-up: with email confirmation on, the confirmation link opens in
 * a new tab, which can't see the sign-up tab's sessionStorage. The link
 * carries the code too (`?code=`), but only if the auth backend keeps the
 * query on its redirect, a setting outside the app. So the code is kept in
 * localStorage, tied to the email that signed up, and only that account gets
 * it back: on a shared computer the next parent never inherits someone
 * else's coach (one submit on the athletes page links the children). It also
 * lapses after three days.
 *
 * Google sign-up returns to the same tab, so it stays in sessionStorage, for
 * an hour: long enough for the round-trip, short enough that someone else
 * signing in later in that tab doesn't inherit it.
 */
const KEY = "gradus.pendingParentCoachCode";
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const TAB_MAX_AGE_MS = 60 * 60 * 1000;
const CODE = /^[A-Z2-9]{8}$/;

type Stored = { code: string; email: string; savedAt: number };
type TabStored = { code: string; savedAt: number };

const fresh = (savedAt: unknown, now: number, maxAge: number) =>
  typeof savedAt === "number" && now - savedAt >= 0 && now - savedAt <= maxAge;

const norm = (email: string) => email.trim().toLowerCase();

/**
 * Save the code for the sign-up about to happen: tied to `email` when there
 * is one (email sign-up), else for this tab only. Replaces any earlier code.
 */
export function savePendingParentInvite(
  code: string,
  email: string | null,
  now = Date.now(),
): void {
  clearPendingParentInvite();
  if (!CODE.test(code)) return;
  try {
    if (email && norm(email)) {
      const stored: Stored = { code, email: norm(email), savedAt: now };
      localStorage.setItem(KEY, JSON.stringify(stored));
    } else {
      const stored: TabStored = { code, savedAt: now };
      sessionStorage.setItem(KEY, JSON.stringify(stored));
    }
  } catch {
    /* storage unavailable (private mode): the link's ?code= still works */
  }
}

/**
 * The code saved for this sign-up, or null: this tab's own copy, or the copy
 * saved for `email` (the signed-in account) if it hasn't lapsed.
 */
export function readPendingParentInvite(email: string | null, now = Date.now()): string | null {
  try {
    const own = sessionStorage.getItem(KEY);
    if (own) {
      const parsed = JSON.parse(own) as Partial<TabStored>;
      if (
        typeof parsed.code === "string" &&
        CODE.test(parsed.code) &&
        fresh(parsed.savedAt, now, TAB_MAX_AGE_MS)
      )
        return parsed.code;
    }
  } catch {
    /* malformed (a plain code from an older build) or unavailable */
  }
  if (!email) return null;
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Stored>;
    if (
      typeof parsed.code === "string" &&
      CODE.test(parsed.code) &&
      parsed.email === norm(email) &&
      fresh(parsed.savedAt, now, MAX_AGE_MS)
    )
      return parsed.code;
  } catch {
    /* malformed or unavailable */
  }
  return null;
}

export function clearPendingParentInvite(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}
