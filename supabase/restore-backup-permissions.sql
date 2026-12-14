-- Permisos mínimos para restaurar boletas desde una copia privada.
-- No concede permisos para borrar ni modificar boletas existentes.
GRANT SELECT, INSERT ON TABLE public.tickets TO service_role;
GRANT SELECT ON TABLE public.raffles TO service_role;
