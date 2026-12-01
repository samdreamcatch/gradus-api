-- Coach reminders (src/lib/coach-reminders.server.ts): an unfinished marketplace draft, and
-- sales waiting on payout setup. One row per reminder already handled, written and read
-- only by the hook route through the service role. A row is claimed before the push goes
-- out, so a retried or overlapping run never sends the same reminder twice.
--
-- kind 'draft':        plan_id is the draft; anchor_at is when it was last edited, so
--                      editing it starts its reminders over; stage 1 (3 days) or 2 (10 days).
-- kind 'payout_setup': plan_id is NULL; anchor_at is the oldest sale still waiting, so a
--                      new wait after everything was paid starts over; stage 1, 2, 3, … .
-- local_date is the America/New_York day it went out: at most one of each kind a day.
CREATE TABLE IF NOT EXISTS public.coach_reminders_sent (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  coach_id uuid NOT NULL REFERENCES public.coach_profiles (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('draft', 'payout_setup')),
  plan_id uuid REFERENCES public.plans (id) ON DELETE CASCADE,
  stage integer NOT NULL CHECK (stage >= 1),
  anchor_at timestamptz NOT NULL,
  local_date date NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'draft') = (plan_id IS NOT NULL))
);

-- One row per reminder: a draft's stage for one edit, or a payout wait's stage.
CREATE UNIQUE INDEX IF NOT EXISTS coach_reminders_sent_once
  ON public.coach_reminders_sent (
    coach_id, kind, COALESCE(plan_id, '00000000-0000-0000-0000-000000000000'::uuid), anchor_at, stage
  );
CREATE INDEX IF NOT EXISTS coach_reminders_sent_coach_day
  ON public.coach_reminders_sent (coach_id, kind, local_date);

GRANT ALL ON public.coach_reminders_sent TO service_role;
ALTER TABLE public.coach_reminders_sent ENABLE ROW LEVEL SECURITY;
-- No policies for anon or authenticated: service-role bookkeeping only.
