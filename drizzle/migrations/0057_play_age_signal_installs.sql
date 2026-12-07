-- Play Age Signals: revoked approvals → athlete paused (Android PRD §6.13 B4,
-- Appendix A S-11; the Google Play twin of app_store_app_transactions and
-- app_store_rescinded_transactions).
--
-- Google Play assigns supervised users' installs an `installId` (Play Age
-- Signals API) and lists revoked approvals in Play Console, with no push
-- channel. So athlete sessions report their installId (`POST /me/play-install`),
-- the server binds account ↔ install here, and the admin imports the Console's
-- revoked-install CSV: every athlete bound to a revoked installId is paused
-- exactly as Apple's RESCIND_CONSENT pauses, and an installId revoked before
-- anyone bound to it is remembered and pauses whoever binds later.
--
-- Service role only: the server writes both tables; no client policies.
-- `user_id` names an auth user but carries no foreign key (the platform does
-- not allow keys into the auth schema): `deleteAuthUser`
-- (src/lib/auth-user-deletion.server.ts) deletes the account's rows before it
-- removes the user. Deleting the athlete row still cascades.
-- Additive. Safe to apply before or after the deploy that uses it.

CREATE TABLE IF NOT EXISTS public.play_age_signal_installs (
  -- The auth user that reported the install. No foreign key: see the header.
  user_id uuid NOT NULL,
  install_id text NOT NULL,
  -- The athlete row of that account at the time of binding (deletion cascades).
  athlete_id uuid NOT NULL REFERENCES public.athletes(id) ON DELETE CASCADE,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, install_id)
);
CREATE INDEX IF NOT EXISTS play_age_signal_installs_install_idx
  ON public.play_age_signal_installs (install_id);
CREATE INDEX IF NOT EXISTS play_age_signal_installs_athlete_idx
  ON public.play_age_signal_installs (athlete_id);
GRANT ALL ON public.play_age_signal_installs TO service_role;
ALTER TABLE public.play_age_signal_installs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.play_age_signal_installs FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.play_revoked_installs (
  install_id text PRIMARY KEY,
  -- The newest revocation Play Console reported for this install.
  revoked_at timestamptz NOT NULL DEFAULT now(),
  -- The import that carried it (see webhook_receipts, source google_play).
  imported_at timestamptz NOT NULL DEFAULT now()
);
GRANT ALL ON public.play_revoked_installs TO service_role;
ALTER TABLE public.play_revoked_installs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.play_revoked_installs FROM PUBLIC, anon, authenticated;
