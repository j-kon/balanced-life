REVOKE ALL PRIVILEGES ON TABLE public.auth_rate_limits, public.email_quota_counters FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auth_rate_limits, public.email_quota_counters TO service_role;

