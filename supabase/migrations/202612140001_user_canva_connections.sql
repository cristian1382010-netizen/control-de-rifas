-- Tokens OAuth de Canva cifrados en el servidor y asociados a una única cuenta.
-- La clave service_role solo debe existir como secreto de Cloudflare Pages.
create table if not exists public.user_canva_connections (
  user_id uuid primary key references auth.users(id) on delete cascade,
  access_token_ciphertext text not null,
  refresh_token_ciphertext text not null,
  token_expires_at timestamptz not null,
  scopes text[] not null default '{}',
  connected_at timestamptz not null default now()
);

alter table public.user_canva_connections enable row level security;

-- No se crean políticas para anon ni authenticated: el navegador no puede leer
-- ni modificar tokens. Las funciones de Cloudflare usan service_role en servidor.
revoke all on table public.user_canva_connections from anon, authenticated;
grant all on table public.user_canva_connections to service_role;
