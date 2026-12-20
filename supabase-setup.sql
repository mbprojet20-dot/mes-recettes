-- Mes recettes : à coller une seule fois dans Supabase > SQL Editor > New query, puis "Run".
-- Chaque personne ne voit et ne modifie que ses propres recettes, prix et photos.

create table if not exists public.recettes (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  id text not null,
  data jsonb not null,
  maj bigint not null,
  supprime boolean not null default false,
  modifie timestamptz not null default now(),
  primary key (user_id, id)
);
create index if not exists recettes_modifie on public.recettes (user_id, modifie);

create table if not exists public.profils (
  user_id uuid primary key default auth.uid() references auth.users on delete cascade,
  mercuriale jsonb not null default '{}'::jsonb,
  cle_api text not null default '',
  maj bigint not null default 0
);

-- date de modification fixée par le serveur (fiable même si l'horloge d'un téléphone est fausse)
create or replace function public.recettes_touch() returns trigger language plpgsql as $$
begin new.modifie := clock_timestamp(); return new; end $$;
drop trigger if exists recettes_touch on public.recettes;
create trigger recettes_touch before insert or update on public.recettes for each row execute function public.recettes_touch();

alter table public.recettes enable row level security;
alter table public.profils enable row level security;
drop policy if exists "recettes perso" on public.recettes;
create policy "recettes perso" on public.recettes for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
drop policy if exists "profil perso" on public.profils;
create policy "profil perso" on public.profils for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
grant select, insert, update, delete on public.recettes, public.profils to authenticated;
revoke all on public.recettes, public.profils from anon;

-- photos (privées, rangées dans un dossier par personne)
insert into storage.buckets (id, name, public) values ('photos', 'photos', false) on conflict (id) do nothing;
drop policy if exists "photos perso lecture" on storage.objects;
drop policy if exists "photos perso ajout" on storage.objects;
drop policy if exists "photos perso modif" on storage.objects;
drop policy if exists "photos perso suppr" on storage.objects;
create policy "photos perso lecture" on storage.objects for select to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "photos perso ajout" on storage.objects for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "photos perso modif" on storage.objects for update to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "photos perso suppr" on storage.objects for delete to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
