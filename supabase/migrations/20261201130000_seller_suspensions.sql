-- Admin › Marketplace › Sellers: suspend or restore a seller
-- (src/lib/seller-suspension.server.ts).
--
-- A suspended seller:
--   * can't sign in: their auth user is banned (Supabase Auth refuses password, magic-link
--     and refresh grants), and sign-in answers "You are blocked by admin.";
--   * is signed out: their sessions are ended (admin_revoke_user_sessions below), so the
--     app can't refresh its token; an access token already issued lasts until it expires;
--   * isn't listed: their plans are hidden from the marketplace and can't be bought.
--     Buyers keep the copies they already have.
-- Restoring lifts the ban and deletes the row.
--
-- A table of its own, not columns on coach_profiles: coaches may update their own profile
-- row, and must never be able to clear a suspension. Server-only: RLS on, no policies, no
-- grants to `authenticated`.
CREATE TABLE IF NOT EXISTS public.seller_suspensions (
  coach_id uuid PRIMARY KEY REFERENCES public.coach_profiles (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 3 AND 500),
  suspended_by uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  suspended_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS seller_suspensions_user_idx ON public.seller_suspensions (user_id);

ALTER TABLE public.seller_suspensions ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.seller_suspensions TO service_role;

-- Ends every session of one user (their refresh tokens go with them, by cascade), so a
-- suspended seller's app can't refresh its token. Service role only.
CREATE OR REPLACE FUNCTION public.admin_revoke_user_sessions(p_user_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  ended integer;
BEGIN
  DELETE FROM auth.sessions WHERE user_id = p_user_id;
  GET DIAGNOSTICS ended = ROW_COUNT;
  RETURN ended;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_revoke_user_sessions(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_revoke_user_sessions(uuid) TO service_role;
