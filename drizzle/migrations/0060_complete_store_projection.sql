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
