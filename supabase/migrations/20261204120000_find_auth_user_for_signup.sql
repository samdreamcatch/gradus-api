-- Exact-match lookup for "newest sign-up wins" (unconfirmed-account.server.ts).
-- The app used the admin user search, which matches substrings of the email
-- and the display name, so a flood of look-alike accounts could hide the one
-- that matters. This returns the single account with exactly that email and
-- only the three facts the check needs. SECURITY DEFINER because auth.users
-- isn't exposed to the API; callable by service_role alone, like
-- find_confirmed_user_by_email.
CREATE OR REPLACE FUNCTION public.find_auth_user_for_signup(_email text)
RETURNS TABLE (id uuid, email_confirmed_at timestamptz, invited_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT u.id, u.email_confirmed_at, u.invited_at
  FROM auth.users u
  WHERE lower(u.email) = lower(trim(_email))
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION public.find_auth_user_for_signup(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.find_auth_user_for_signup(text) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.find_auth_user_for_signup(text) TO service_role;


-- The guarded delete (delete_unconfirmed_auth_user) isn't here: Lovable won't
-- apply a function that deletes auth.users rows directly. The app re-reads the
-- account right before the admin API delete instead (unconfirmed-account.server.ts).
