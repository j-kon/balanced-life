-- 1. Partial indexes for 'processing' lock recovery & priority queue claims
CREATE INDEX IF NOT EXISTS idx_email_queue_priority_processing_due
  ON public.email_queue (
    (CASE WHEN channel_kind = 'transactional' THEN 0 ELSE 1 END),
    status,
    next_attempt_at,
    locked_until,
    id
  )
  WHERE status IN ('pending', 'retrying', 'processing');

CREATE INDEX IF NOT EXISTS idx_notification_events_processing_due
  ON public.notification_events (push_status, next_attempt_at, locked_until, id)
  WHERE push_status IN ('pending', 'processing');

CREATE OR REPLACE FUNCTION public.claim_due_email_queue_jobs(
  p_limit integer DEFAULT 25,
  p_lock_seconds integer DEFAULT 120
)
RETURNS SETOF public.email_queue
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now text := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_lock_until text := to_char((clock_timestamp() + make_interval(secs => GREATEST(30, p_lock_seconds))) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  RETURN QUERY
  WITH candidate AS (
    SELECT q.id
    FROM public.email_queue q
    WHERE (
      (
        q.status IN ('pending', 'retrying')
        AND (q.next_attempt_at IS NULL OR q.next_attempt_at <= v_now)
        AND (q.locked_until IS NULL OR q.locked_until <= v_now)
      )
      OR (
        q.status = 'processing'
        AND q.locked_until IS NOT NULL
        AND q.locked_until <= v_now
      )
    )
    ORDER BY
      CASE WHEN q.channel_kind = 'transactional' THEN 0 ELSE 1 END ASC,
      q.id ASC
    LIMIT GREATEST(1, LEAST(p_limit, 100))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.email_queue q
  SET
    status = 'processing',
    locked_until = v_lock_until,
    updated_at = v_now
  FROM candidate c
  WHERE q.id = c.id
  RETURNING q.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_due_email_queue_jobs(integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_due_email_queue_jobs(integer, integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_email_queue_jobs(integer, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_due_notification_events(
  p_limit integer DEFAULT 25,
  p_lock_seconds integer DEFAULT 120
)
RETURNS SETOF public.notification_events
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now text := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_lock_until text := to_char((clock_timestamp() + make_interval(secs => GREATEST(30, p_lock_seconds))) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  RETURN QUERY
  WITH candidate AS (
    SELECT e.id
    FROM public.notification_events e
    WHERE (
      (
        e.push_status = 'pending'
        AND (e.next_attempt_at IS NULL OR e.next_attempt_at <= v_now)
        AND (e.locked_until IS NULL OR e.locked_until <= v_now)
      )
      OR (
        e.push_status = 'processing'
        AND e.locked_until IS NOT NULL
        AND e.locked_until <= v_now
      )
    )
    ORDER BY e.id ASC
    LIMIT GREATEST(1, LEAST(p_limit, 100))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.notification_events e
  SET
    push_status = 'processing',
    locked_until = v_lock_until
  FROM candidate c
  WHERE e.id = c.id
  RETURNING e.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_due_notification_events(integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_due_notification_events(integer, integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_notification_events(integer, integer) TO service_role;

-- 2. Persistent, concurrency-safe PostgreSQL rate limiter for sensitive authentication endpoints
CREATE TABLE IF NOT EXISTS public.auth_rate_limits (
  bucket_key text PRIMARY KEY,
  attempt_count integer NOT NULL DEFAULT 1,
  window_reset_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_reset
  ON public.auth_rate_limits (window_reset_at);

ALTER TABLE public.auth_rate_limits ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.consume_auth_rate_limit(
  p_bucket_key text,
  p_limit integer DEFAULT 30,
  p_window_seconds integer DEFAULT 60
)
RETURNS TABLE(allowed boolean, current_count integer, retry_after_seconds integer)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_reset timestamptz := v_now + make_interval(secs => GREATEST(1, p_window_seconds));
  v_count integer;
  v_window_end timestamptz;
BEGIN
  INSERT INTO public.auth_rate_limits (bucket_key, attempt_count, window_reset_at, updated_at)
  VALUES (p_bucket_key, 1, v_reset, v_now)
  ON CONFLICT (bucket_key) DO UPDATE
  SET
    attempt_count = CASE
      WHEN public.auth_rate_limits.window_reset_at <= v_now THEN 1
      ELSE public.auth_rate_limits.attempt_count + 1
    END,
    window_reset_at = CASE
      WHEN public.auth_rate_limits.window_reset_at <= v_now THEN v_reset
      ELSE public.auth_rate_limits.window_reset_at
    END,
    updated_at = v_now
  RETURNING public.auth_rate_limits.attempt_count, public.auth_rate_limits.window_reset_at
  INTO v_count, v_window_end;

  RETURN QUERY
  SELECT
    (v_count <= GREATEST(1, p_limit)) AS allowed,
    v_count AS current_count,
    GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_window_end - v_now)))::integer) AS retry_after_seconds;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_auth_rate_limit(text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.consume_auth_rate_limit(text, integer, integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_auth_rate_limit(text, integer, integer) TO service_role;

