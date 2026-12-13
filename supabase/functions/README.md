# Función segura de cuentas y administración

Esta carpeta contiene el código fuente de la función Supabase Edge Function `admin-users`.

## Secretos requeridos en Supabase

En Supabase > Edge Functions > Secrets, agrega:

- Nombre: `ADMIN_EMAIL`
- Valor: `cristian1382010@gmail.com`

No crees manualmente `SUPABASE_SERVICE_ROLE_KEY`: Supabase la inyecta en Edge Functions. Nunca la pongas en el HTML ni en GitHub.

## Despliegue

Desde Supabase CLI, en la raíz del proyecto:

```sh
supabase functions deploy admin-users
```

La función valida el token de sesión con Supabase Auth. La acción `list_users` solo responde al correo configurado en `ADMIN_EMAIL`. La acción `delete_my_account` solo puede borrar la cuenta asociada al token autenticado y elimina primero sus boletas y rifas.

## Importante

La función debe desplegarse y probarse antes de conectar botones en la interfaz. El borrado de cuenta es irreversible. Haz un respaldo de la información antes de probarlo.
