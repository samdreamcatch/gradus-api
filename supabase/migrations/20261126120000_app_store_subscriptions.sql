-- lovable-cron-fallback-reviewed: The App Store sweep runs once an hour (24 runs/day), the backstop for Apple notifications that never arrive; each run reads at most four bounded 200-row batches with a 40-second budget, so recurring Cloud compute cost is small and has been reviewed.
-- In-App Purchase (PRD decision #70, §6.8; milestone IAP2).
--
-- One row per Apple subscription (its `originalTransactionId`, per
-- environment). The newest signed transaction and renewal info Apple sent,
-- each with its own signing time, plus which Gradus account it belongs to.
--
-- Access is still read from the billing columns on coach_profiles and
-- parent_profiles; `projected` says those columns currently hold this row.
-- No column is added to the profile tables on purpose: the app code must be
-- able to run before this migration is applied, and their guard triggers stay
-- as they are.
--
-- Service role only: the server writes it after verifying Apple's signature,
-- and reads it for the signed-in user. A deleted Gradus account leaves the
-- row unbound (user_id null): Apple keeps billing until the person cancels,
-- and a new Gradus account can claim it again. `user_id` names an auth user
-- but carries no foreign key (the platform does not allow keys into the auth
-- schema): `deleteAuthUser` (src/lib/auth-user-deletion.server.ts) unbinds
-- the rows before it removes the user.
--
-- Additive. Safe to apply before or after the deploy that uses it.

CREATE TABLE IF NOT EXISTS public.app_store_subscriptions (
  original_transaction_id text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('Production', 'Sandbox')),
  -- The auth user it belongs to. No foreign key: see the header.
  user_id uuid,
  -- `appAccountToken` of the newest purchase, whoever it names.
  account_token uuid,
  product_id text NOT NULL,
  plan text NOT NULL CHECK (plan IN ('coach', 'coach_pro', 'team')),
  -- The newest transaction.
  transaction_id text NOT NULL,
  purchased_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  offer_type integer,
  offer_identifier text,
  offer_discount_type text,
  transaction_signed_at timestamptz NOT NULL,
  -- The earliest signature seen for this transaction. Apple can renew hours
  -- before the period starts, so `purchased_at` may be later than this.
  first_signed_at timestamptz NOT NULL,
  -- The plan in force until `purchased_at`, when an early renewal changes it.
  previous_plan text CHECK (previous_plan IN ('coach', 'coach_pro', 'team')),
  -- The newest renewal info; null until one arrives.
  auto_renew boolean,
  next_product_id text,
  in_billing_retry boolean NOT NULL DEFAULT false,
  grace_expires_at timestamptz,
  renewal_signed_at timestamptz,
  -- The profile's billing columns hold this row, and what was written there:
  -- they are ours only while they still read exactly this.
  projected boolean NOT NULL DEFAULT false,
  projected_columns jsonb,
  -- A live web (Stripe) plan this row took the columns from, to put back.
  displaced_web jsonb,
  -- 'promo_free' when paid access replaced a free grant, so it can come back.
  prior_entitlement text,
  -- Optimistic lock: the webhook, the app and the sweep can write at once.
  version integer NOT NULL DEFAULT 1,
  -- When the sweep last looked; the longest unlooked-at go first.
  checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (original_transaction_id, environment)
);

CREATE INDEX IF NOT EXISTS app_store_subscriptions_user_idx
  ON public.app_store_subscriptions (user_id);
CREATE INDEX IF NOT EXISTS app_store_subscriptions_expires_idx
  ON public.app_store_subscriptions (expires_at);
CREATE INDEX IF NOT EXISTS app_store_subscriptions_checked_idx
  ON public.app_store_subscriptions (checked_at NULLS FIRST) WHERE user_id IS NOT NULL;

GRANT ALL ON public.app_store_subscriptions TO service_role;
ALTER TABLE public.app_store_subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.app_store_subscriptions FROM PUBLIC, anon, authenticated;

-- Put a decision on a profile: its billing columns and the marks on the
-- App Store rows behind it change together or not at all, and only while every
-- row and the columns are still what the decision was made from. False means
-- something changed: read again and decide again.
CREATE OR REPLACE FUNCTION public.commit_app_store_projection(
  p_role text,
  p_user_id uuid,
  p_expected jsonb,
  p_profile jsonb,
  p_rows jsonb
) RETURNS boolean
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  r jsonb;
  seen integer;
  matched integer;
BEGIN
  IF p_role NOT IN ('coach', 'parent') THEN
    RAISE EXCEPTION 'unknown role %', p_role;
  END IF;

  FOR r IN SELECT value FROM jsonb_array_elements(p_rows)
    ORDER BY value->>'original_transaction_id', value->>'environment'
  LOOP
    SELECT s.version INTO seen FROM public.app_store_subscriptions s
      WHERE s.original_transaction_id = r->>'original_transaction_id'
        AND s.environment = r->>'environment'
        AND s.user_id = p_user_id
      FOR UPDATE;
    IF NOT FOUND OR seen <> (r->>'version')::integer THEN RETURN false; END IF;
  END LOOP;

  IF p_role = 'coach' THEN
    UPDATE public.coach_profiles c SET
      subscription_status = CASE WHEN p_profile ? 'subscription_status' THEN p_profile->>'subscription_status' ELSE c.subscription_status END,
      subscription_tier = CASE WHEN p_profile ? 'subscription_tier' THEN p_profile->>'subscription_tier' ELSE c.subscription_tier END,
      trial_ends_at = CASE WHEN p_profile ? 'trial_ends_at' THEN (p_profile->>'trial_ends_at')::timestamptz ELSE c.trial_ends_at END,
      current_period_end = CASE WHEN p_profile ? 'current_period_end' THEN (p_profile->>'current_period_end')::timestamptz ELSE c.current_period_end END,
      entitlement = CASE WHEN p_profile ? 'entitlement' THEN p_profile->>'entitlement' ELSE c.entitlement END,
      founding_pro_trial_used = CASE WHEN p_profile ? 'founding_pro_trial_used' THEN (p_profile->>'founding_pro_trial_used')::boolean ELSE c.founding_pro_trial_used END,
      founding_pro_trial_started_at = CASE WHEN p_profile ? 'founding_pro_trial_started_at' THEN (p_profile->>'founding_pro_trial_started_at')::timestamptz ELSE c.founding_pro_trial_started_at END
    WHERE c.user_id = p_user_id
      AND c.subscription_status IS NOT DISTINCT FROM p_expected->>'subscription_status'
      AND c.subscription_tier IS NOT DISTINCT FROM p_expected->>'subscription_tier'
      AND c.current_period_end IS NOT DISTINCT FROM (p_expected->>'current_period_end')::timestamptz
      AND c.entitlement IS NOT DISTINCT FROM p_expected->>'entitlement'
      AND c.organization_id IS NOT DISTINCT FROM (p_expected->>'organization_id')::uuid;
  ELSE
    UPDATE public.parent_profiles p SET
      subscription_status = CASE WHEN p_profile ? 'subscription_status' THEN p_profile->>'subscription_status' ELSE p.subscription_status END,
      current_period_end = CASE WHEN p_profile ? 'current_period_end' THEN (p_profile->>'current_period_end')::timestamptz ELSE p.current_period_end END
    WHERE p.user_id = p_user_id
      AND p.subscription_status IS NOT DISTINCT FROM p_expected->>'subscription_status'
      AND p.current_period_end IS NOT DISTINCT FROM (p_expected->>'current_period_end')::timestamptz;
  END IF;
  GET DIAGNOSTICS matched = ROW_COUNT;
  IF matched <> 1 THEN RETURN false; END IF;

  UPDATE public.app_store_subscriptions s SET
    projected = (v.value->'mark'->>'projected')::boolean,
    projected_columns = nullif(v.value->'mark'->'projected_columns', 'null'::jsonb),
    displaced_web = nullif(v.value->'mark'->'displaced_web', 'null'::jsonb),
    prior_entitlement = v.value->'mark'->>'prior_entitlement',
    version = s.version + 1,
    updated_at = now()
  FROM jsonb_array_elements(p_rows) v
  WHERE s.original_transaction_id = v.value->>'original_transaction_id'
    AND s.environment = v.value->>'environment'
    AND jsonb_typeof(v.value->'mark') = 'object';
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.commit_app_store_projection(text, uuid, jsonb, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_app_store_projection(text, uuid, jsonb, jsonb, jsonb) TO service_role;

-- The sweep (src/lib/app-store-sync.server.ts), once an hour at :37.
-- Same shape and credential as 20260927120100_practice_nudges_cron.sql.
-- The earlier draft's 15-minute name is unscheduled too, in case it exists.
DO $$ BEGIN PERFORM cron.unschedule('app-store-sync-every-15-min'); EXCEPTION WHEN OTHERS THEN NULL; END $$;
DO $$ BEGIN PERFORM cron.unschedule('app-store-sync-hourly'); EXCEPTION WHEN OTHERS THEN NULL; END $$;

SELECT cron.schedule(
  'app-store-sync-hourly',
  '37 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://project--d9b69d11-663e-4423-8783-c75a42c0e56f.lovable.app/api/public/hooks/app-store-sync',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'email_queue_service_role_key')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000
  );
  $$
);
