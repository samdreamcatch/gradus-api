-- lovable-cron-fallback-reviewed: new coach-reminders job (unfinished marketplace drafts, and
-- sales waiting on payout setup); hourly, same service-role credential as the other push crons.
--
-- Same shape as 20260927120100_practice_nudges_cron.sql: the hook route
-- (src/lib/cron-auth.ts) requires the service role key, read from the vault.
-- Hourly: the route itself decides what's due by the America/New_York clock
-- (a first payout reminder 8 AM–9 PM, the rest at 10 AM–1 PM), so DST needs nothing here.

DO $$ BEGIN PERFORM cron.unschedule('coach-reminders-hourly'); EXCEPTION WHEN OTHERS THEN NULL; END $$;

SELECT cron.schedule(
  'coach-reminders-hourly',
  '5 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://project--d9b69d11-663e-4423-8783-c75a42c0e56f.lovable.app/api/public/hooks/coach-reminders',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'email_queue_service_role_key')
    ),
    body := '{}'::jsonb
  );
  $$
);
