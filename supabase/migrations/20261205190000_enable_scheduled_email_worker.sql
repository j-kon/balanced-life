-- Enable automatic 5-minute scheduled email queue processing alongside notifications
-- in public.invoke_notification_worker_cron() (balanced-life-notifications-5m).
-- Email processing remains gated by EMAIL_DELIVERY_ENABLED and EMAIL_DOMAIN_VERIFIED
-- inside balanced-life-worker.

CREATE OR REPLACE FUNCTION public.invoke_notification_worker_cron()
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'vault', 'extensions'
AS $function$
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
    url := v_worker_url || '?mode=all',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Worker-Secret', v_worker_secret
    ),
    body := '{"mode":"all"}'::jsonb,
    timeout_milliseconds := 25000
  ) INTO v_request_id;

  RETURN v_request_id;
END;
$function$;
