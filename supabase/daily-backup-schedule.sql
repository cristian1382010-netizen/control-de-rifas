-- Control de Rifas: copias automáticas diarias en Supabase Storage.
-- Ejecutar en Supabase > SQL Editor DESPUÉS de:
-- 1) Desplegar la Edge Function daily-backup con Verify JWT desactivado.
-- 2) Crear en Supabase Vault estos secretos:
--    control_rifas_project_url   = https://gelaibxhxwghlzrbjleh.supabase.co
--    control_rifas_secret_key   = clave secreta de API del proyecto (sb_secret_...).
--    control_rifas_cron_secret  = el mismo valor configurado como Edge Function secret CRON_SECRET.
-- No pegues service_role ni otros secretos en el código de la app o en GitHub.

do $$
begin
  if to_regnamespace('cron') is null then
    raise exception 'Activa la extensión pg_cron en Supabase y vuelve a ejecutar este archivo.';
  end if;
  if to_regnamespace('net') is null then
    raise exception 'Activa la extensión pg_net en Supabase y vuelve a ejecutar este archivo.';
  end if;
  if to_regnamespace('vault') is null then
    raise exception 'Activa Vault en Supabase y vuelve a ejecutar este archivo.';
  end if;
  if (
    select count(distinct name)
    from vault.decrypted_secrets
    where name in (
      'control_rifas_project_url',
      'control_rifas_secret_key',
      'control_rifas_cron_secret'
    )
  ) <> 3 then
    raise exception 'Faltan secretos en Vault. Revisa los tres nombres indicados al inicio del archivo.';
  end if;
end
$$;

-- Bucket privado: un único objeto latest.json por cuenta.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'control-rifas-backups',
  'control-rifas-backups',
  false,
  52428800,
  array['application/json']
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

-- Cada usuario autenticado solo puede leer el respaldo ubicado en su propia carpeta.
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'storage'
      and tablename = 'objects'
      and policyname = 'Users can read their own Control de Rifas backups'
  ) then
    create policy "Users can read their own Control de Rifas backups"
      on storage.objects
      for select
      to authenticated
      using (
        bucket_id = 'control-rifas-backups'
        and (storage.foldername(name))[1] = auth.uid()::text
      );
  end if;
end
$$;

-- Reemplaza la programación anterior con una ejecución diaria a las 04:00,
-- hora de Colombia (09:00 UTC). El mismo objeto se sobrescribe solo si la
-- nueva copia se construye y carga correctamente.
do $$
declare
  existing_job record;
begin
  for existing_job in
    select jobid from cron.job where jobname = 'control-rifas-backup-diario'
  loop
    perform cron.unschedule(existing_job.jobid);
  end loop;
end
$$;

select cron.schedule(
  'control-rifas-backup-diario',
  '0 9 * * *',
  $job$
    select net.http_post(
      url := (
        select decrypted_secret
        from vault.decrypted_secrets
        where name = 'control_rifas_project_url'
      ) || '/functions/v1/daily-backup',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'apikey', (
          select decrypted_secret
          from vault.decrypted_secrets
          where name = 'control_rifas_secret_key'
        ),
        'x-cron-secret', (
          select decrypted_secret
          from vault.decrypted_secrets
          where name = 'control_rifas_cron_secret'
        )
      ),
      body := jsonb_build_object('source', 'supabase-pg-cron'),
      timeout_milliseconds := 30000
    );
  $job$
);
