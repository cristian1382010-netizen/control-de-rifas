-- Restore the administrator role only for the verified, allowlisted account.
-- Called by the app after an authenticated session is established.
CREATE OR REPLACE FUNCTION public.restore_admin_role()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_email text;
BEGIN
  IF v_user_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT lower(u.email)
    INTO v_email
  FROM auth.users AS u
  WHERE u.id = v_user_id
    AND u.email_confirmed_at IS NOT NULL;

  IF v_email IS DISTINCT FROM 'cristian1382010@gmail.com' THEN
    RETURN false;
  END IF;

  INSERT INTO public.profiles (id, display_name, role)
  SELECT
    u.id,
    coalesce(u.raw_user_meta_data ->> 'display_name', ''),
    'admin'
  FROM auth.users AS u
  WHERE u.id = v_user_id
  ON CONFLICT (id)
  DO UPDATE SET role = 'admin';

  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.restore_admin_role() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.restore_admin_role() FROM anon;
GRANT EXECUTE ON FUNCTION public.restore_admin_role() TO authenticated;
