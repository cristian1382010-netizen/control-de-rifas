# Recuperación de cuenta durante 30 días

## Qué hace

- Antes de eliminar una cuenta, la función `prepare_account_deletion` crea dentro de PostgreSQL un archivo privado con todas las rifas y sus boletas.
- El respaldo conserva configuración, títulos, fechas, compradores, teléfonos, estados, notas y recordatorios.
- La cuenta se elimina solo después de que la copia se haya creado correctamente.
- Al registrarse e iniciar sesión con el mismo correo verificado, la aplicación intenta recuperar automáticamente todas las rifas y boletas antes de cargar el espacio de trabajo.
- La restauración conserva los IDs originales de rifas y boletas, cambia el propietario al nuevo ID de Auth y no sobrescribe datos si la cuenta nueva ya tiene rifas.
- Cada archivo solo se puede restaurar una vez y deja de ser elegible al cumplir 30 días.
- La función diaria `daily-backup` elimina los archivos vencidos. Aunque la limpieza se retrase, la restauración rechaza archivos vencidos.

## Seguridad

La tabla `account_recovery_archives` tiene RLS activado y no concede acceso a `anon` ni `authenticated`. Solo las funciones con `service_role` pueden leer, crear o purgar archivos. La restauración se ejecuta mediante una función SQL que obtiene el usuario desde `auth.uid()` y verifica el correo confirmado directamente en `auth.users`; no acepta correos ni IDs suministrados por el navegador.

## Activación pendiente

1. Revisar el PR y preparar una cuenta de prueba con datos ficticios.
2. Aplicar primero `202612150001_restore_admin_role.sql` en Supabase. Esta función solo concede el rol admin al correo autorizado y confirmado, comprobado directamente en `auth.users`.
3. Aplicar después `202612150002_account_recovery_30_days.sql`. Esta migración crea el archivo privado de recuperación y las funciones de respaldo/restauración.
4. Desplegar la función `admin-users` actualizada.
5. Desplegar `daily-backup` actualizado para purgar respaldos vencidos. Mantener activo el Cron diario ya configurado.
6. Solo después de aplicar ambas migraciones, desplegar la versión web integrada. Al iniciar sesión, la aplicación sincroniza primero el rol autorizado y luego intenta recuperar los datos antes de cargar el espacio de trabajo.
7. Probar el ciclo completo con la cuenta de prueba: crear una rifa y boletas ficticias, eliminar esa cuenta y volver a registrarse con el mismo correo verificado. Confirmar que se restauran todos los datos.

**Orden crítico:** no publicar la nueva página antes de aplicar ambas migraciones. No eliminar la cuenta principal ni usar datos reales durante las pruebas. La recuperación de datos y la restauración del rol están integradas en este PR; el PR #49 queda como propuesta separada y no debe fusionarse aparte.
