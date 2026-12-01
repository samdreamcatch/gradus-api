-- Coach promo codes for several plans (src/lib/coach-promo-codes.server.ts).
--
-- A code used to apply to all of the coach's plans (plan_id NULL) or to one
-- (plan_id set). This table lists the plans a code applies to, so one code can
-- cover any number of them:
--   no rows for a code  → every one of the coach's plans (as plan_id NULL was);
--   rows                → only those plans.
--
-- The code itself stays one row in coach_promo_codes: its discount, uses,
-- end date and on/off, and its uses and revenue (counted from
-- plan_purchases.promo_code_id), are shared across its plans.
--
-- coach_promo_codes.plan_id is kept for app builds that still read it: the
-- server writes the plan there when a code has exactly one, NULL otherwise.
-- It's no longer read; it can be dropped once those builds are gone.
--
-- Server-only, like coach_promo_codes: RLS on, no policies, no grants to
-- `authenticated`. The API uses the service role and checks the caller owns
-- the code and every plan.
--
-- Additive and safe for the live app: one new table, filled from plan_id.
CREATE TABLE IF NOT EXISTS public.coach_promo_code_plans (
  promo_code_id uuid NOT NULL REFERENCES public.coach_promo_codes (id) ON DELETE CASCADE,
  plan_id uuid NOT NULL REFERENCES public.plans (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (promo_code_id, plan_id)
);

-- Deleting a plan removes it from its codes (the cascade looks codes up by plan).
CREATE INDEX IF NOT EXISTS coach_promo_code_plans_plan_idx
  ON public.coach_promo_code_plans (plan_id);

ALTER TABLE public.coach_promo_code_plans ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.coach_promo_code_plans TO service_role;

-- Codes made for one plan keep applying to just that plan.
INSERT INTO public.coach_promo_code_plans (promo_code_id, plan_id)
SELECT id, plan_id FROM public.coach_promo_codes WHERE plan_id IS NOT NULL
ON CONFLICT DO NOTHING;
