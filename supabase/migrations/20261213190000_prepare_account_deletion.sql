-- Prepare account deletion in one database transaction.
-- Called only by the admin-users Edge Function using the service-role key.
CREATE OR REPLACE FUNCTION public.prepare_account_deletion(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_user_id is required';
  END IF;

  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;

  -- Preserve audit rows for 30 days; retries never extend an existing deadline.
  UPDATE public.audit_logs
  SET purge_after = now() + interval '30 days'
  WHERE purge_after IS NULL
    AND (actor_id = p_user_id OR owner_id = p_user_id);

  -- Avoid the admin_id foreign-key restriction when the Auth user is removed.
  UPDATE public.support_sessions
  SET admin_id = NULL
  WHERE admin_id = p_user_id;

  -- tickets are removed by the raffles -> tickets ON DELETE CASCADE constraint.
  DELETE FROM public.raffles
  WHERE owner_id = p_user_id;

  DELETE FROM public.profiles
  WHERE id = p_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.prepare_account_deletion(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.prepare_account_deletion(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.prepare_account_deletion(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.prepare_account_deletion(uuid) TO service_role;
