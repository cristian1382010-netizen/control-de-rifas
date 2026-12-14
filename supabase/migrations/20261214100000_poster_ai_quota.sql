-- Límites diarios para la generación de afiches con IA.
-- 3 generaciones por usuario y 20 para toda la aplicación por día UTC.
-- Los contadores se actualizan de forma atómica en una transacción.

create table if not exists public.poster_ai_daily_user (
  usage_date date not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  generations integer not null default 0 check (generations >= 0),
  primary key (usage_date, user_id)
);

create table if not exists public.poster_ai_daily_global (
  usage_date date primary key,
  generations integer not null default 0 check (generations >= 0)
);

alter table public.poster_ai_daily_user enable row level security;
alter table public.poster_ai_daily_global enable row level security;
revoke all on table public.poster_ai_daily_user from public, anon, authenticated;
revoke all on table public.poster_ai_daily_global from public, anon, authenticated;

create or replace function public.consume_poster_generation()
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_user uuid := auth.uid();
  v_day date := (now() at time zone 'utc')::date;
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
$$;

revoke all on function public.consume_poster_generation() from public, anon;
grant execute on function public.consume_poster_generation() to authenticated;

-- Revertir una reserva si el proveedor no logra generar una imagen.
create or replace function public.release_poster_generation()
returns void
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_user uuid := auth.uid();
  v_day date := (now() at time zone 'utc')::date;
begin
  if v_user is null then
    raise exception 'Not authenticated';
  end if;

  update public.poster_ai_daily_user
  set generations = generations - 1
  where usage_date = v_day and user_id = v_user and generations > 0;

  update public.poster_ai_daily_global
  set generations = generations - 1
  where usage_date = v_day and generations > 0;
end;
$$;

revoke all on function public.release_poster_generation() from public, anon;
grant execute on function public.release_poster_generation() to authenticated;
