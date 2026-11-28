-- Atomic, concurrency-safe email quota reservation for concurrent Edge workers.
CREATE TABLE IF NOT EXISTS public.email_quota_counters (
  period_key text PRIMARY KEY,
  sent_count integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.email_quota_counters ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.reserve_email_quota_slot(
  p_channel_kind text,
  p_daily_limit integer DEFAULT 100,
  p_monthly_limit integer DEFAULT 3000,
  p_transactional_reserve integer DEFAULT 20
)
RETURNS TABLE(allowed boolean, daily_used integer, monthly_used integer, reason text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_day_key text := 'day:' || to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD');
  v_month_key text := 'month:' || to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM');
  v_day_start text := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD') || 'T00:00:00.000Z';
  v_month_start text := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM') || '-01T00:00:00.000Z';
  v_day_used integer;
  v_month_used integer;
  v_day_cap integer;
BEGIN
  INSERT INTO public.email_quota_counters (period_key, sent_count)
  SELECT v_day_key, COUNT(*)::int FROM public.email_queue WHERE status = 'sent' AND sent_at >= v_day_start
  ON CONFLICT (period_key) DO NOTHING;

  INSERT INTO public.email_quota_counters (period_key, sent_count)
  SELECT v_month_key, COUNT(*)::int FROM public.email_queue WHERE status = 'sent' AND sent_at >= v_month_start
  ON CONFLICT (period_key) DO NOTHING;

  SELECT sent_count INTO v_day_used FROM public.email_quota_counters WHERE period_key = v_day_key FOR UPDATE;
  SELECT sent_count INTO v_month_used FROM public.email_quota_counters WHERE period_key = v_month_key FOR UPDATE;

  IF v_month_used >= GREATEST(1, p_monthly_limit) THEN
    RETURN QUERY SELECT false, v_day_used, v_month_used, 'Monthly sending limit reached';
    RETURN;
  END IF;

  IF p_channel_kind = 'transactional' THEN
    v_day_cap := GREATEST(1, p_daily_limit);
  ELSE
    v_day_cap := GREATEST(0, p_daily_limit - GREATEST(0, LEAST(p_daily_limit, p_transactional_reserve)));
  END IF;

  IF v_day_used >= v_day_cap THEN
    RETURN QUERY SELECT false, v_day_used, v_month_used,
      CASE WHEN p_channel_kind = 'transactional'
        THEN 'Daily sending limit reached'
        ELSE 'Daily optional capacity reached; remaining quota reserved for transactional emails'
      END;
    RETURN;
  END IF;

  UPDATE public.email_quota_counters SET sent_count = sent_count + 1, updated_at = clock_timestamp() WHERE period_key = v_day_key;
  UPDATE public.email_quota_counters SET sent_count = sent_count + 1, updated_at = clock_timestamp() WHERE period_key = v_month_key;

  RETURN QUERY SELECT true, v_day_used + 1, v_month_used + 1, 'Reserved';
END;
$$;

CREATE OR REPLACE FUNCTION public.release_email_quota_slot()
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_day_key text := 'day:' || to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD');
  v_month_key text := 'month:' || to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM');
BEGIN
  UPDATE public.email_quota_counters SET sent_count = GREATEST(0, sent_count - 1), updated_at = clock_timestamp() WHERE period_key = v_day_key;
  UPDATE public.email_quota_counters SET sent_count = GREATEST(0, sent_count - 1), updated_at = clock_timestamp() WHERE period_key = v_month_key;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_email_quota_slot(text, integer, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reserve_email_quota_slot(text, integer, integer, integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_email_quota_slot(text, integer, integer, integer) TO service_role;

REVOKE ALL ON FUNCTION public.release_email_quota_slot() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.release_email_quota_slot() FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_email_quota_slot() TO service_role;

