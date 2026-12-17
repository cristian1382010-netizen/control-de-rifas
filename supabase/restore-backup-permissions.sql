-- Permisos mínimos para copias y restauración de rifas/boletas.
-- La Edge Function valida el usuario y limita toda operación a su propio owner_id.
-- No se concede permiso para borrar ni actualizar registros existentes.
GRANT SELECT, INSERT ON TABLE public.raffles TO service_role;
GRANT SELECT, INSERT ON TABLE public.tickets TO service_role;
