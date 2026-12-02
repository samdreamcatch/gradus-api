-- Live Board on Android (Android PRD §6.9, Appendix A S-13).
--
-- `live_activity_sessions` is the server's memory of which Live Board
-- activities it has started, updated and ended for a follower. Android has
-- no Live Activities: the same decisions drive an FCM data message
-- (`board_activity`) to the follower's Android devices, and an iPhone and an
-- Android phone on one account need separate bookkeeping. So each row names
-- its platform, and the unique key widens to include it. Existing rows are
-- iOS, so iOS behaviour is unchanged.
--
-- Additive. The code (src/lib/live-activities.server.ts) writes iOS rows
-- through the old key until this is applied, and Android rows only after.

ALTER TABLE public.live_activity_sessions
  ADD COLUMN IF NOT EXISTS platform text NOT NULL DEFAULT 'ios'
  CHECK (platform IN ('ios', 'android'));

ALTER TABLE public.live_activity_sessions
  DROP CONSTRAINT IF EXISTS live_activity_sessions_user_id_activity_key_key;

ALTER TABLE public.live_activity_sessions
  DROP CONSTRAINT IF EXISTS live_activity_sessions_user_id_activity_key_platform_key;
ALTER TABLE public.live_activity_sessions
  ADD CONSTRAINT live_activity_sessions_user_id_activity_key_platform_key
  UNIQUE (user_id, activity_key, platform);
