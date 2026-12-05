-- lovable-cron-fallback-reviewed: The Google Play reconcile job runs once an hour (24 runs/day): it retries refund revokes, acknowledges purchases inside Google's three-day window and backs up missed notifications; each run reads bounded 100-row batches with a 40-second budget, so recurring Cloud compute cost is small and has been reviewed.
-- Google Play Billing (Android PRD A10 revised 2026-11-27, §6.8 D, E; milestone PB2).
--
-- One row per Google Play subscription purchase token. A plan change issues a
-- new token that carries `linked_purchase_token` (the token it replaced), so a
-- subscription is a chain of rows; the newest token is the one that counts and
-- the one it replaced is marked `superseded_by`. The row keeps what Google
-- said at the last read (`subscriptionsv2.get`), when it was read
-- (`fetched_at`: an older read never overwrites a newer one), whether the
-- server acknowledged it, and a refusal (`refused_at`) that is revoked with a
-- full refund and never acknowledged.
--
-- Access is still read from the billing columns on coach_profiles and
-- parent_profiles; `projected` says those columns currently hold this row,
-- exactly as app_store_subscriptions does. No column is added to the profile
-- tables.
--
-- Service role only: the server writes it after reading Google, and reads it
-- for the signed-in user. A deleted Gradus account leaves the row unbound
-- (user_id null): the token stays, so a later account can claim it and
-- Admin → Billing still shows it. `user_id` names an auth user but carries no
-- foreign key (the platform does not allow keys into the auth schema):
-- `deleteAuthUser` (src/lib/auth-user-deletion.server.ts) unbinds the rows
-- before it removes the user.
--
-- Additive. Safe to apply before or after the deploy that uses it.

CREATE TABLE IF NOT EXISTS public.play_subscriptions (
  purchase_token text PRIMARY KEY,
  -- The token this one replaced (upgrade, downgrade, plan change).
  linked_purchase_token text,
  -- The token that replaced this one; it no longer counts once set.
  superseded_by text,
  -- 'Test' when Google marks the purchase `testPurchase` (license testers).
  environment text NOT NULL CHECK (environment IN ('Production', 'Test')),
  -- The auth user it belongs to. No foreign key: see the header.
  user_id uuid,
  -- `obfuscatedExternalAccountId` of the purchase, whoever it names.
  account_token uuid,
  product_id text NOT NULL,
  base_plan_id text,
  offer_id text,
  plan text NOT NULL CHECK (plan IN ('coach', 'coach_pro', 'team')),
  -- A deferred change's next product.
  next_product_id text,
  subscription_state text NOT NULL,
  started_at timestamptz,
  -- Line item expiryTime; Google rolls it forward during grace.
  expires_at timestamptz,
  auto_renew boolean,
  -- True while the line item is in a free-trial offer phase.
  trialing boolean NOT NULL DEFAULT false,
  acknowledged boolean NOT NULL DEFAULT false,
  -- Rule 4 refusal, stored before the revoke call; never acknowledged.
  refused_at timestamptz,
  refusal_reason text CHECK (refusal_reason IN ('wrong_role', 'charging_elsewhere', 'duplicate_play')),
  -- When the refusal's revoke (full refund) succeeded.
  refund_revoked_at timestamptz,
  -- outOfAppPurchaseContext, stored on the first read (gone after acknowledgement).
  expired_purchase_token text,
  expired_account_token uuid,
  -- EXPIRED by replacementCancellation; access held until the new token lands.
  replaced_at timestamptz,
  -- voidedTimeMillis, else the notification's eventTimeMillis.
  revoked_at timestamptz,
  latest_order_id text,
  -- When Google was read; an older read never overwrites a newer one.
  fetched_at timestamptz NOT NULL,
  -- The profile's billing columns hold this row, and what was written there.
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
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS play_subscriptions_user_idx
  ON public.play_subscriptions (user_id);
CREATE INDEX IF NOT EXISTS play_subscriptions_expires_idx
  ON public.play_subscriptions (expires_at);
CREATE INDEX IF NOT EXISTS play_subscriptions_checked_idx
  ON public.play_subscriptions (checked_at NULLS FIRST) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS play_subscriptions_unacknowledged_idx
  ON public.play_subscriptions (created_at) WHERE acknowledged = false AND refused_at IS NULL;
CREATE INDEX IF NOT EXISTS play_subscriptions_refused_idx
  ON public.play_subscriptions (refused_at) WHERE refused_at IS NOT NULL AND refund_revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS play_subscriptions_linked_idx
  ON public.play_subscriptions (linked_purchase_token) WHERE linked_purchase_token IS NOT NULL;

ALTER TABLE public.play_subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.play_subscriptions FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.play_subscriptions TO service_role;

-- Put a decision on a profile: its billing columns and the marks on the store
-- rows behind it (App Store and Google Play) change together or not at all,
-- and only while every row and the columns are still what the decision was
-- made from. False means something changed: read again and decide again.
--
-- Succeeds commit_app_store_projection (20261126120000), which stays until
-- every deploy calls this one; a later migration drops it. Each row in
-- p_rows names its store: {"store": "apple", "original_transaction_id",
-- "environment", "version", "mark"} or {"store": "google_play",
-- "purchase_token", "version", "mark"}. Rows are locked in one fixed order
-- (App Store rows by key, then Play rows by token, then the profile), so two
-- concurrent commits can never deadlock.
CREATE OR REPLACE FUNCTION public.commit_store_projection(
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
    WHERE coalesce(value->>'store', 'apple') = 'apple'
    ORDER BY value->>'original_transaction_id', value->>'environment'
  LOOP
    SELECT s.version INTO seen FROM public.app_store_subscriptions s
      WHERE s.original_transaction_id = r->>'original_transaction_id'
        AND s.environment = r->>'environment'
        AND s.user_id = p_user_id
      FOR UPDATE;
    IF NOT FOUND OR seen <> (r->>'version')::integer THEN RETURN false; END IF;
  END LOOP;

  FOR r IN SELECT value FROM jsonb_array_elements(p_rows)
    WHERE value->>'store' = 'google_play'
    ORDER BY value->>'purchase_token'
  LOOP
    SELECT s.version INTO seen FROM public.play_subscriptions s
      WHERE s.purchase_token = r->>'purchase_token'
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
  WHERE coalesce(v.value->>'store', 'apple') = 'apple'
    AND s.original_transaction_id = v.value->>'original_transaction_id'
    AND s.environment = v.value->>'environment'
    AND jsonb_typeof(v.value->'mark') = 'object';

  UPDATE public.play_subscriptions s SET
    projected = (v.value->'mark'->>'projected')::boolean,
    projected_columns = nullif(v.value->'mark'->'projected_columns', 'null'::jsonb),
    displaced_web = nullif(v.value->'mark'->'displaced_web', 'null'::jsonb),
    prior_entitlement = v.value->'mark'->>'prior_entitlement',
    version = s.version + 1,
    updated_at = now()
  FROM jsonb_array_elements(p_rows) v
  WHERE v.value->>'store' = 'google_play'
    AND s.purchase_token = v.value->>'purchase_token'
    AND jsonb_typeof(v.value->'mark') = 'object';
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.commit_store_projection(text, uuid, jsonb, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_store_projection(text, uuid, jsonb, jsonb, jsonb) TO service_role;

-- The reconcile job (src/lib/play-sync.server.ts): refused rows to revoke,
-- acknowledgements owed, replaced tokens to settle, lapsed rows, a daily
-- look at live rows, and the Voided Purchases backstop.
-- Once an hour at :07. Same shape and credential as app-store-sync-hourly.
-- The earlier draft's 15-minute name is unscheduled too, in case it exists.
DO $$ BEGIN PERFORM cron.unschedule('play-sync-every-15-min'); EXCEPTION WHEN OTHERS THEN NULL; END $$;
DO $$ BEGIN PERFORM cron.unschedule('play-sync-hourly'); EXCEPTION WHEN OTHERS THEN NULL; END $$;

SELECT cron.schedule(
  'play-sync-hourly',
  '7 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://project--d9b69d11-663e-4423-8783-c75a42c0e56f.lovable.app/api/public/hooks/play-sync',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'email_queue_service_role_key')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000
  );
  $$
);
