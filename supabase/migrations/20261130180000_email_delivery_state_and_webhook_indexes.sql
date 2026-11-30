-- Distinguish accepted ('sent') vs confirmed ('delivered') email states and index Resend webhook lookups.

ALTER TABLE public.email_queue
  ADD COLUMN IF NOT EXISTS delivered_at text;

DO $$
DECLARE
  v_constraint text;
BEGIN
  SELECT conname INTO v_constraint
  FROM pg_constraint
  WHERE conrelid = 'public.email_queue'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%status%'
  LIMIT 1;

  IF v_constraint IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.email_queue DROP CONSTRAINT %I', v_constraint);
  END IF;
END $$;

ALTER TABLE public.email_queue
  ADD CONSTRAINT email_queue_status_check CHECK (
    status IN (
      'pending',
      'processing',
      'retrying',
      'sent',
      'delivered',
      'failed',
      'skipped',
      'suppressed',
      'bounced',
      'complained',
      'cancelled'
    )
  );

CREATE INDEX IF NOT EXISTS idx_email_queue_provider_message_id
  ON public.email_queue (provider_message_id)
  WHERE provider_message_id <> '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_email_delivery_events_provider_event_unique
  ON public.email_delivery_events (provider_name, provider_event_id)
  WHERE provider_event_id <> '';

-- Keep atomic quota seeding accurate when emails transition from 'sent' to 'delivered', 'bounced', or 'complained'.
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
  SELECT v_day_key, COUNT(*)::int
  FROM public.email_queue
  WHERE status IN ('sent', 'delivered', 'bounced', 'complained')
    AND sent_at >= v_day_start
  ON CONFLICT (period_key) DO NOTHING;

  INSERT INTO public.email_quota_counters (period_key, sent_count)
  SELECT v_month_key, COUNT(*)::int
  FROM public.email_queue
  WHERE status IN ('sent', 'delivered', 'bounced', 'complained')
    AND sent_at >= v_month_start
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

REVOKE ALL ON FUNCTION public.reserve_email_quota_slot(text, integer, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reserve_email_quota_slot(text, integer, integer, integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_email_quota_slot(text, integer, integer, integer) TO service_role;
