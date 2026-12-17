-- Source snapshot for the Colombia-local daily poster quota.
-- Applied to the shared Supabase project as migration 20261217044700 (poster_quota_colombia_day).
-- The deployed function was verified read-only; do not reapply this SQL.
-- Changes the daily quota boundary from UTC midnight to Colombia local midnight.
CREATE OR REPLACE FUNCTION public.consume_poster_generation()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_user uuid := auth.uid();
  v_day date := (timezone('America/Bogota', now()))::date;
  v_user_count integer;
  v_global_count integer;
begin
  if v_user is null then
    raise exception 'Not authenticated';
  end if;

  insert into public.poster_ai_daily_user (usage_date, user_id, generations)
  values (v_day, v_user, 0)
  on conflict (usage_date, user_id) do nothing;

  select generations into v_user_count
  from public.poster_ai_daily_user
  where usage_date = v_day and user_id = v_user
  for update;

  if v_user_count >= 3 then
    return jsonb_build_object('allowed', false, 'reason', 'user_limit', 'remaining', 0);
  end if;

  insert into public.poster_ai_daily_global (usage_date, generations)
  values (v_day, 0)
  on conflict (usage_date) do nothing;

  select generations into v_global_count
  from public.poster_ai_daily_global
  where usage_date = v_day
  for update;

  if v_global_count >= 20 then
    return jsonb_build_object('allowed', false, 'reason', 'global_limit', 'remaining', 3 - v_user_count);
  end if;

  update public.poster_ai_daily_user
  set generations = v_user_count + 1
  where usage_date = v_day and user_id = v_user;

  update public.poster_ai_daily_global
  set generations = v_global_count + 1
  where usage_date = v_day;

  return jsonb_build_object('allowed', true, 'remaining', 2 - v_user_count);
end;
$function$;
