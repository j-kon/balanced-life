-- Concurrency-safe PostgreSQL queue claiming & atomic operational helpers
-- Designed for Supabase Edge Functions + scheduled pg_cron / external cron invocations.
-- Access restricted strictly to service_role (never callable by anon or authenticated).

CREATE INDEX IF NOT EXISTS idx_email_queue_priority_due
  ON public.email_queue (
    (CASE WHEN channel_kind = 'transactional' THEN 0 ELSE 1 END),
    status,
    next_attempt_at,
    id
  )
  WHERE status IN ('pending', 'retrying');

CREATE INDEX IF NOT EXISTS idx_notification_events_due
  ON public.notification_events (push_status, next_attempt_at, id)
  WHERE push_status IN ('pending', 'retrying');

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
    WHERE q.status IN ('pending', 'retrying')
      AND (q.next_attempt_at IS NULL OR q.next_attempt_at <= v_now)
      AND (q.locked_until IS NULL OR q.locked_until <= v_now)
    ORDER BY
      CASE WHEN q.channel_kind = 'transactional' THEN 0 ELSE 1 END ASC,
      q.id ASC
    LIMIT GREATEST(1, LEAST(p_limit, 100))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.email_queue q
  SET
    status = 'sending',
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
    WHERE e.push_status IN ('pending', 'retrying')
      AND (e.next_attempt_at IS NULL OR e.next_attempt_at <= v_now)
      AND (e.locked_until IS NULL OR e.locked_until <= v_now)
    ORDER BY e.id ASC
    LIMIT GREATEST(1, LEAST(p_limit, 100))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.notification_events e
  SET
    push_status = 'sending',
    locked_until = v_lock_until
  FROM candidate c
  WHERE e.id = c.id
  RETURNING e.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_due_notification_events(integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_due_notification_events(integer, integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_notification_events(integer, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.deduct_printed_book_stock_if_available(
  p_order_id bigint
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_qty bigint;
  v_deducted boolean;
  v_stock_raw text;
  v_stock bigint;
  v_now text := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  SELECT quantity, stock_deducted
  INTO v_qty, v_deducted
  FROM public.printed_orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND OR v_deducted THEN
    RETURN false;
  END IF;

  SELECT value INTO v_stock_raw
  FROM public.settings
  WHERE key = 'printedBookStockCount'
  FOR UPDATE;

  IF v_stock_raw IS NOT NULL AND btrim(v_stock_raw) <> '' THEN
    v_stock := GREATEST(0, floor(v_stock_raw::numeric)::bigint);
    UPDATE public.settings
    SET value = GREATEST(0, v_stock - v_qty)::text
    WHERE key = 'printedBookStockCount';
  END IF;

  UPDATE public.printed_orders
  SET stock_deducted = true, updated_at = v_now
  WHERE id = p_order_id;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.deduct_printed_book_stock_if_available(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.deduct_printed_book_stock_if_available(bigint) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.deduct_printed_book_stock_if_available(bigint) TO service_role;
