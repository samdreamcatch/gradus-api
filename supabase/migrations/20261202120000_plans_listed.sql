-- The plan editor's "Publish in marketplace" switch: an active plan is sold on the
-- marketplace only while `listed` is on. Off, it stays active (usable, assignable)
-- but nobody can find or buy it.
--
-- The marketplace lists a plan that is active, listed and has no athlete
-- (src/lib/marketplace-plans.server.ts); checkout and "Ask your parent" follow
-- the same rule.
--
-- Default on: every plan there is now keeps the switch on, so everything on the
-- marketplace today stays there, and an app or web build that never sends
-- `listed` publishes to the marketplace as before.
-- Additive; safe to apply before or after the deploy that reads it.

ALTER TABLE public.plans ADD COLUMN IF NOT EXISTS listed boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN public.plans.listed IS
  'The "Publish in marketplace" switch. An active plan with no athlete is on the marketplace only while this is true; false keeps it active but private.';
