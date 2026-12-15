-- Secure 30-day recovery of raffles and tickets after account deletion.
-- Archives are private, service-role-only, tied to a verified email, and single-use.

CREATE TABLE IF NOT EXISTS public.account_recovery_archives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  old_owner_id uuid NOT NULL,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days'),
  claimed_by uuid,
  restored_at timestamptz
);

CREATE INDEX IF NOT EXISTS account_recovery_archives_email_expiry_idx
  ON public.account_recovery_archives (lower(email), expires_at)
  WHERE restored_at IS NULL;

ALTER TABLE public.account_recovery_archives ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.account_recovery_archives FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.account_recovery_archives TO service_role;

-- Archive all account data in the same transaction before deleting its rows.
CREATE OR REPLACE FUNCTION public.prepare_account_deletion(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_email text;
  v_snapshot jsonb;
BEGIN
  IF p_user_id IS NULL OR COALESCE(auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;

  SELECT lower(u.email) INTO v_email
  FROM auth.users AS u
  WHERE u.id = p_user_id AND u.email_confirmed_at IS NOT NULL;

  IF v_email IS NULL THEN
    RAISE EXCEPTION 'A verified email is required to protect account recovery';
  END IF;

  SELECT jsonb_build_object(
    'format', 'CONTROL_RIFAS_ACCOUNT_RECOVERY_V1',
    'old_owner_id', p_user_id,
    'archived_at', now(),
    'raffles', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'raffle', to_jsonb(r),
          'tickets', COALESCE((
            SELECT jsonb_agg(to_jsonb(t) ORDER BY t.number)
            FROM public.tickets AS t WHERE t.raffle_id = r.id
          ), '[]'::jsonb)
        ) ORDER BY r.created_at
      )
      FROM public.raffles AS r WHERE r.owner_id = p_user_id
    ), '[]'::jsonb)
  ) INTO v_snapshot;

  IF jsonb_array_length(v_snapshot->'raffles') > 0 THEN
    INSERT INTO public.account_recovery_archives(email, old_owner_id, snapshot)
    VALUES (v_email, p_user_id, v_snapshot);
  END IF;

  UPDATE public.audit_logs
  SET purge_after = now() + interval '30 days'
  WHERE purge_after IS NULL
    AND (actor_id = p_user_id OR owner_id = p_user_id);

  UPDATE public.support_sessions SET admin_id = NULL WHERE admin_id = p_user_id;
  DELETE FROM public.raffles WHERE owner_id = p_user_id;
  DELETE FROM public.profiles WHERE id = p_user_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.prepare_account_deletion(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prepare_account_deletion(uuid) TO service_role;

-- Restore every unexpired archive for the authenticated, verified email.
-- The operation is transactional, single-use, and refuses to overwrite active raffles.
CREATE OR REPLACE FUNCTION public.restore_account_data()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_email text;
  v_archive record;
  v_entry jsonb;
  v_ticket jsonb;
  v_raffle_count integer := 0;
  v_ticket_count integer := 0;
  v_archive_count integer := 0;
  v_old_owner uuid;
  v_raffle_id uuid;
  v_ticket_id uuid;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT lower(u.email) INTO v_email
  FROM auth.users AS u
  WHERE u.id = v_user_id AND u.email_confirmed_at IS NOT NULL;

  IF v_email IS NULL THEN
    RETURN jsonb_build_object('restored', false, 'reason', 'verified_email_required');
  END IF;

  IF EXISTS (SELECT 1 FROM public.raffles WHERE owner_id = v_user_id) THEN
    RETURN jsonb_build_object('restored', false, 'reason', 'account_has_existing_raffles');
  END IF;

  FOR v_archive IN
    SELECT a.id, a.old_owner_id, a.snapshot
    FROM public.account_recovery_archives AS a
    WHERE lower(a.email) = v_email
      AND a.expires_at > now()
      AND a.restored_at IS NULL
    ORDER BY a.created_at
    FOR UPDATE
  LOOP
    IF v_archive.snapshot->>'format' IS DISTINCT FROM 'CONTROL_RIFAS_ACCOUNT_RECOVERY_V1'
       OR v_archive.snapshot->>'old_owner_id' IS DISTINCT FROM v_archive.old_owner_id::text
       OR jsonb_typeof(v_archive.snapshot->'raffles') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Invalid recovery archive';
    END IF;

    v_old_owner := v_archive.old_owner_id;

    FOR v_entry IN SELECT value FROM jsonb_array_elements(v_archive.snapshot->'raffles')
    LOOP
      IF (v_entry->'raffle'->>'owner_id')::uuid IS DISTINCT FROM v_old_owner THEN
        RAISE EXCEPTION 'Archive owner mismatch';
      END IF;

      v_raffle_id := (v_entry->'raffle'->>'id')::uuid;
      IF EXISTS (SELECT 1 FROM public.raffles WHERE id = v_raffle_id) THEN
        RAISE EXCEPTION 'Raffle ID collision; restoration safely cancelled';
      END IF;

      INSERT INTO public.raffles(id, owner_id, title, config, created_at, updated_at)
      VALUES (
        v_raffle_id, v_user_id,
        v_entry->'raffle'->>'title',
        COALESCE(v_entry->'raffle'->'config', '{}'::jsonb),
        COALESCE((v_entry->'raffle'->>'created_at')::timestamptz, now()),
        COALESCE((v_entry->'raffle'->>'updated_at')::timestamptz, now())
      );
      v_raffle_count := v_raffle_count + 1;

      IF jsonb_typeof(v_entry->'tickets') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Invalid ticket archive';
      END IF;

      FOR v_ticket IN SELECT value FROM jsonb_array_elements(v_entry->'tickets')
      LOOP
        IF (v_ticket->>'raffle_id')::uuid IS DISTINCT FROM v_raffle_id THEN
          RAISE EXCEPTION 'Ticket raffle mismatch';
        END IF;
        v_ticket_id := (v_ticket->>'id')::uuid;
        IF EXISTS (SELECT 1 FROM public.tickets WHERE id = v_ticket_id) THEN
          RAISE EXCEPTION 'Ticket ID collision; restoration safely cancelled';
        END IF;

        INSERT INTO public.tickets(
          id, raffle_id, number, status, buyer_name, phone, notes, reminder, created_at, updated_at
        ) VALUES (
          v_ticket_id, v_raffle_id,
          (v_ticket->>'number')::integer,
          COALESCE(v_ticket->>'status', 'available'),
          v_ticket->>'buyer_name',
          v_ticket->>'phone',
          v_ticket->>'notes',
          v_ticket->>'reminder',
          COALESCE((v_ticket->>'created_at')::timestamptz, now()),
          COALESCE((v_ticket->>'updated_at')::timestamptz, now())
        );
        v_ticket_count := v_ticket_count + 1;
      END LOOP;
    END LOOP;

    UPDATE public.account_recovery_archives
    SET claimed_by = v_user_id, restored_at = now()
    WHERE id = v_archive.id;
    v_archive_count := v_archive_count + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'restored', v_archive_count > 0,
    'archive_count', v_archive_count,
    'raffle_count', v_raffle_count,
    'ticket_count', v_ticket_count
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.restore_account_data() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_account_data() TO authenticated;
