-- Coach reminders, as the client set them (2026-12-09; src/lib/coach-reminders.server.ts):
-- an unfinished draft weekly until the coach dismisses it, and sales waiting on payout
-- setup 24 hours in, then weekly, with support emailed once the wait passes a month.
-- Two more kinds of row in coach_reminders_sent:
--
-- kind 'draft_dismissed': the coach cleared a draft reminder from their inbox. plan_id is
--                         the draft and anchor_at the edit it was reminded about, so editing
--                         the draft again starts its reminders over.
-- kind 'payout_flag':     support@ was emailed about this coach's wait. plan_id is NULL and
--                         anchor_at the oldest waiting sale, so it's once per wait.
--
-- The unique index (coach_id, kind, plan_id, anchor_at, stage) already keeps each to one row.

ALTER TABLE public.coach_reminders_sent
  DROP CONSTRAINT IF EXISTS coach_reminders_sent_kind_check;
ALTER TABLE public.coach_reminders_sent
  ADD CONSTRAINT coach_reminders_sent_kind_check
  CHECK (kind IN ('draft', 'payout_setup', 'draft_dismissed', 'payout_flag'));

-- A draft row and a dismissal name their draft; the payout rows don't.
ALTER TABLE public.coach_reminders_sent
  DROP CONSTRAINT IF EXISTS coach_reminders_sent_check;
ALTER TABLE public.coach_reminders_sent
  ADD CONSTRAINT coach_reminders_sent_check
  CHECK ((kind IN ('draft', 'draft_dismissed')) = (plan_id IS NOT NULL));
