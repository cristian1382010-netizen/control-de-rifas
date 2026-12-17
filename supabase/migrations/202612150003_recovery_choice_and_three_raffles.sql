-- Recuperación explícita y límite de tres rifas por cuenta.
ALTER TABLE public.account_recovery_archives
  ADD COLUMN IF NOT EXISTS declined_at timestamptz;

CREATE INDEX IF NOT EXISTS account_recovery_archives_lookup_idx
  ON public.account_recovery_archives (lower(email), expires_at)
  WHERE restored_at IS NULL AND declined_at IS NULL;

CREATE OR REPLACE FUNCTION public.preview_account_recovery()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_email text;
  v_archive_count integer := 0;
  v_raffle_count integer := 0;
  v_ticket_count integer := 0;
  v_expires_at timestamptz;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT lower(u.email) INTO v_email
  FROM auth.users AS u
  WHERE u.id = v_user_id AND u.email_confirmed_at IS NOT NULL;

  IF v_email IS NULL THEN
    RETURN jsonb_build_object('available', false, 'reason', 'verified_email_required');
  END IF;

  IF EXISTS (SELECT 1 FROM public.raffles WHERE owner_id = v_user_id) THEN
    RETURN jsonb_build_object('available', false, 'reason', 'account_has_existing_raffles');
  END IF;

  SELECT count(*)::integer,
         COALESCE(sum(
           CASE WHEN jsonb_typeof(a.snapshot->'raffles') = 'array'
             THEN jsonb_array_length(a.snapshot->'raffles') ELSE 0 END
         ), 0)::integer,
         min(a.expires_at)
    INTO v_archive_count, v_raffle_count, v_expires_at
  FROM public.account_recovery_archives AS a
  WHERE lower(a.email) = v_email
    AND a.expires_at > now()
    AND a.restored_at IS NULL
    AND a.declined_at IS NULL;

  SELECT COALESCE(sum(
           CASE WHEN jsonb_typeof(e.value->'tickets') = 'array'
             THEN jsonb_array_length(e.value->'tickets') ELSE 0 END
         ), 0)::integer
    INTO v_ticket_count
  FROM public.account_recovery_archives AS a
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(a.snapshot->'raffles') = 'array'
      THEN a.snapshot->'raffles' ELSE '[]'::jsonb END
  ) AS e(value)
  WHERE lower(a.email) = v_email
    AND a.expires_at > now()
    AND a.restored_at IS NULL
    AND a.declined_at IS NULL;

  RETURN jsonb_build_object(
    'available', v_archive_count > 0,
    'archive_count', v_archive_count,
    'raffle_count', v_raffle_count,
    'ticket_count', v_ticket_count,
    'expires_at', v_expires_at
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.decline_account_recovery()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_email text;
  v_count integer := 0;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT lower(u.email) INTO v_email
  FROM auth.users AS u
  WHERE u.id = v_user_id AND u.email_confirmed_at IS NOT NULL;

  IF v_email IS NULL THEN
    RETURN jsonb_build_object('declined', false, 'reason', 'verified_email_required');
  END IF;

  UPDATE public.account_recovery_archives
  SET declined_at = now()
  WHERE lower(email) = v_email
    AND expires_at > now()
    AND restored_at IS NULL
    AND declined_at IS NULL;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN jsonb_build_object('declined', v_count > 0, 'archive_count', v_count);
END;
$function$;

CREATE OR REPLACE FUNCTION public.restore_account_data()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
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
      AND a.declined_at IS NULL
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

CREATE OR REPLACE FUNCTION public.enforce_max_three_raffles()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_count integer;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.owner_id IS NOT DISTINCT FROM OLD.owner_id THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.owner_id::text, 0));

  IF TG_OP = 'UPDATE' THEN
    SELECT count(*)::integer INTO v_count
    FROM public.raffles
    WHERE owner_id = NEW.owner_id AND id <> OLD.id;
  ELSE
    SELECT count(*)::integer INTO v_count
    FROM public.raffles
    WHERE owner_id = NEW.owner_id;
  END IF;

  IF v_count >= 3 THEN
    RAISE EXCEPTION 'raffle_limit_reached'
      USING ERRCODE = 'check_violation',
            HINT = 'Cada cuenta puede tener máximo 3 rifas.';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS raffles_max_three_per_owner ON public.raffles;
CREATE TRIGGER raffles_max_three_per_owner
BEFORE INSERT OR UPDATE OF owner_id ON public.raffles
FOR EACH ROW EXECUTE FUNCTION public.enforce_max_three_raffles();

REVOKE ALL ON FUNCTION public.preview_account_recovery() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.decline_account_recovery() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.preview_account_recovery() TO authenticated;
GRANT EXECUTE ON FUNCTION public.decline_account_recovery() TO authenticated;

