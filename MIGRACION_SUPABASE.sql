-- Control de Rifas: ampliar tickets para conservar recordatorios de la app original.
-- Ejecutar una sola vez en Supabase > Editor SQL. Es seguro si la columna ya existe.
alter table public.tickets
  add column if not exists reminder text;

-- Mantener permisos de cliente autenticado limitados a las políticas RLS existentes.
-- No conceder permisos a anon ni exponer service_role en el navegador.
