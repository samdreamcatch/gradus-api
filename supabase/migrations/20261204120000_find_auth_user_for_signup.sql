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

-- The delete itself, guarded in the same statement: the owner can confirm
-- between the app's lookup and its delete, and a confirmed (or invited)
-- account must never be removed. Deleting the auth.users row is what the
-- admin API does; identities, sessions and the app's cascading rows go with
-- it. Returns true when a row was removed.
CREATE OR REPLACE FUNCTION public.delete_unconfirmed_auth_user(_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _n integer;
BEGIN
  DELETE FROM auth.users u
  WHERE u.id = _id
    AND u.email_confirmed_at IS NULL
    AND u.phone_confirmed_at IS NULL
    AND u.invited_at IS NULL;
  GET DIAGNOSTICS _n = ROW_COUNT;
  RETURN _n > 0;
END
$$;

REVOKE ALL ON FUNCTION public.delete_unconfirmed_auth_user(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.delete_unconfirmed_auth_user(uuid) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_unconfirmed_auth_user(uuid) TO service_role;
