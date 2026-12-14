# Copias de seguridad automáticas y manuales

Los respaldos automáticos y manuales guardan en el bucket privado `control-rifas-backups` una copia JSON por cuenta, con todas sus rifas y boletas. La ruta es `<user_id>/latest.json`: se conserva un único objeto por cuenta. La nueva copia se valida y se carga con `upsert`; si la generación o la carga falla, el objeto anterior no se elimina ni se reemplaza.

## Configuración necesaria en Supabase

1. En **Edge Functions**, despliega la función `daily-backup` desde `supabase/functions/daily-backup/index.ts` y la función `manual-backup` desde `supabase/functions/manual-backup/index.ts`.
2. En `manual-backup`, deja **Verify JWT activado**. La función valida el token de la sesión y obtiene el ID del usuario desde Supabase; nunca acepta un ID de propietario enviado por el navegador.
3. En `daily-backup`, desactiva **Verify JWT**. Esta función valida por sí misma el encabezado privado `x-cron-secret`.
4. En **Edge Function Secrets**, agrega `CRON_SECRET` con una cadena aleatoria larga (mínimo 32 caracteres). No la compartas ni la pongas en GitHub.
5. En **Vault**, crea estos tres secretos (los nombres deben coincidir exactamente):
   - `control_rifas_project_url`: `https://gelaibxhxwghlzrbjleh.supabase.co`
   - `control_rifas_secret_key`: la clave secreta de API del proyecto (`sb_secret_...`), no la publishable.
   - `control_rifas_cron_secret`: exactamente el mismo valor que guardaste como `CRON_SECRET`.
6. Abre **SQL Editor**, pega y ejecuta el contenido de `supabase/daily-backup-schedule.sql`.

La programación ejecuta el trabajo todos los días a las **04:00, hora de Colombia**. Supabase Cron usa UTC, por eso el horario configurado es 09:00 UTC.

## Copia manual desde la aplicación

En **Menú de herramientas > Respaldo y recuperación**, el botón **Crear copia de seguridad ahora** sincroniza primero los cambios pendientes y después invoca `manual-backup` con la sesión autenticada. La función valida la sesión en Supabase y solo respalda las rifas y boletas cuyo `owner_id` coincide con el usuario autenticado. La copia manual reemplaza el mismo archivo privado `<user_id>/latest.json` que usa la tarea diaria; si falla la generación o la carga, el respaldo anterior se conserva. La aplicación confirma el número de boletas respaldadas al terminar.

## Comprobar la programación

En SQL Editor:

```sql
select jobname, schedule, active
from cron.job
where jobname = 'control-rifas-backup-diario';
```

Para revisar solicitudes recientes:

```sql
select id, status_code, timed_out, error_msg, created
from net._http_response
order by created desc
limit 10;
```

El código HTTP de la función debe ser 200. El objeto privado se puede comprobar en **Storage > control-rifas-backups**. No hagas público el bucket ni compartas sus enlaces.

## Seguridad y conservación

- No se modifica ninguna fila de `raffles` ni `tickets`.
- No se elimina ningún comprador ni boleta.
- El respaldo contiene nombres, teléfonos y demás datos de la rifa: el bucket permanece privado.
- Cada ejecución automática o manual reemplaza únicamente `latest.json` de esa cuenta y solo después de crear, validar y cargar la nueva copia correctamente.
- Si la ejecución falla, se conserva la copia anterior.
