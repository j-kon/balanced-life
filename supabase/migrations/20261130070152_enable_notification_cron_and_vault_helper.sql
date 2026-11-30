-- Enable pg_cron and pg_net for free-tier-friendly 5-minute notification-only scheduling.
-- Scheduler credentials (URL and X-Worker-Secret) are stored strictly in Supabase Vault,
-- never hardcoded in migrations or cron.job command text.

CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;
CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;

CREATE OR REPLACE FUNCTION public.invoke_notification_worker_cron()
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, vault, extensions
AS $$
DECLARE
  v_worker_url text;
  v_worker_secret text;
  v_request_id bigint;
BEGIN
  SELECT decrypted_secret INTO v_worker_url
  FROM vault.decrypted_secrets
  WHERE name = 'balanced_life_worker_url'
  ORDER BY created_at DESC
  LIMIT 1;

  SELECT decrypted_secret INTO v_worker_secret
  FROM vault.decrypted_secrets
  WHERE name = 'balanced_life_worker_secret'
  ORDER BY created_at DESC
  LIMIT 1;

  IF v_worker_url IS NULL OR v_worker_secret IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT net.http_post(
    url := v_worker_url || '?mode=notifications',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Worker-Secret', v_worker_secret
    ),
    body := '{"mode":"notifications"}'::jsonb,
    timeout_milliseconds := 10000
  ) INTO v_request_id;

  RETURN v_request_id;
END;
$$;

REVOKE ALL ON FUNCTION public.invoke_notification_worker_cron() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.invoke_notification_worker_cron() TO service_role;

-- Schedule every 5 minutes in notification-only mode (never processes email jobs)
DO $$
DECLARE
  v_existing_job_id bigint;
BEGIN
  SELECT jobid INTO v_existing_job_id
  FROM cron.job
  WHERE jobname = 'balanced-life-notifications-5m'
  LIMIT 1;

  IF v_existing_job_id IS NOT NULL THEN
    PERFORM cron.unschedule(v_existing_job_id);
  END IF;

  PERFORM cron.schedule(
    'balanced-life-notifications-5m',
    '*/5 * * * *',
    'SELECT public.invoke_notification_worker_cron();'
  );
END;
$$;
