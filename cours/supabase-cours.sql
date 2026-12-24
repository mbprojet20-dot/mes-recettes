-- Mes cours : à coller une seule fois dans Supabase > SQL Editor > New query, puis "Run".
-- À faire après supabase-setup.sql (déjà fait pour les recettes). Ne touche pas aux recettes.
-- Chaque personne ne voit que ses cours et ceux qu'on partage avec elle.

create table if not exists public.cours (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  id text not null,
  data jsonb not null,
  maj bigint not null,
  supprime boolean not null default false,
  modifie timestamptz not null default now(),
  primary key (user_id, id)
);
create index if not exists cours_modifie on public.cours (user_id, modifie);

create or replace function public.cours_touch() returns trigger language plpgsql as $$
begin new.modifie := clock_timestamp(); return new; end $$;
drop trigger if exists cours_touch on public.cours;
create trigger cours_touch before insert or update on public.cours for each row execute function public.cours_touch();

alter table public.cours enable row level security;
grant select, insert, update, delete on public.cours to authenticated;
revoke all on public.cours from anon;

-- Cours en commun : le propriétaire donne accès à ses cours à un autre compte (depuis Réglages dans l'appli des cours).
-- Cela n'ouvre que les cours, jamais les recettes, les prix ni la clé.
create table if not exists public.cours_acces (
  proprietaire uuid not null references auth.users on delete cascade,
  membre uuid not null references auth.users on delete cascade,
  primary key (proprietaire, membre),
  check (proprietaire <> membre)
);
alter table public.cours_acces enable row level security;
drop policy if exists "acces lecture" on public.cours_acces;
drop policy if exists "acces retrait" on public.cours_acces;
create policy "acces lecture" on public.cours_acces for select to authenticated
  using ((select auth.uid()) in (proprietaire, membre));
create policy "acces retrait" on public.cours_acces for delete to authenticated
  using (proprietaire = (select auth.uid()));
revoke all on public.cours_acces from anon, authenticated;
grant select, delete on public.cours_acces to authenticated;

-- comptes dont la personne connectée peut voir les cours : le sien et ceux qui lui ont donné accès
create or replace function public.cours_accessibles() returns setof uuid
  language sql stable security definer set search_path = '' as $$
  select auth.uid() union select proprietaire from public.cours_acces where membre = auth.uid() $$;
-- donne accès à MES cours au compte qui a cette adresse ; renvoie false si aucun autre compte ne l'a
create or replace function public.partager_cours(adresse text) returns boolean
  language plpgsql security definer set search_path = '' as $$
declare m uuid;
begin
  if auth.uid() is null then return false; end if;
  select id into m from auth.users where lower(email) = lower(trim(adresse)) and id <> auth.uid() limit 1;
  if m is null then return false; end if;
  insert into public.cours_acces values (auth.uid(), m) on conflict do nothing;
  return true;
end $$;
create or replace function public.liste_partages() returns table (uid uuid, email text, sens text)
  language sql stable security definer set search_path = '' as $$
  select u.id, u.email::text, 'recu' from public.cours_acces a join auth.users u on u.id = a.proprietaire where a.membre = auth.uid()
  union all
  select u.id, u.email::text, 'donne' from public.cours_acces a join auth.users u on u.id = a.membre where a.proprietaire = auth.uid() $$;
revoke execute on function public.cours_accessibles(), public.partager_cours(text), public.liste_partages() from public, anon;
grant execute on function public.cours_accessibles(), public.partager_cours(text), public.liste_partages() to authenticated;

drop policy if exists "cours perso" on public.cours;
drop policy if exists "cours accessibles" on public.cours;
create policy "cours accessibles" on public.cours for all to authenticated
  using (user_id in (select public.cours_accessibles())) with check (user_id in (select public.cours_accessibles()));

-- documents et photos des cours : dossier <compte>/cours/ du stockage privé déjà créé pour les recettes
drop policy if exists "cours fichiers lecture" on storage.objects;
drop policy if exists "cours fichiers ajout" on storage.objects;
drop policy if exists "cours fichiers modif" on storage.objects;
drop policy if exists "cours fichiers suppr" on storage.objects;
create policy "cours fichiers lecture" on storage.objects for select to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[2] = 'cours' and (storage.foldername(name))[1] in (select x::text from public.cours_accessibles() x));
create policy "cours fichiers ajout" on storage.objects for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[2] = 'cours' and (storage.foldername(name))[1] in (select x::text from public.cours_accessibles() x));
create policy "cours fichiers modif" on storage.objects for update to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[2] = 'cours' and (storage.foldername(name))[1] in (select x::text from public.cours_accessibles() x));
create policy "cours fichiers suppr" on storage.objects for delete to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[2] = 'cours' and (storage.foldername(name))[1] in (select x::text from public.cours_accessibles() x));
