-- Mise à jour 018 : saisie des codes dealer depuis le tableau de bord support (module « Saisie codes dealer »,
-- réservé au profil supervision). À lancer dans Supabase : SQL Editor > New query > coller > Run.
--
-- Jusqu'ici la table code_dealer (013) n'était lisible que par la fonction « gateway » (clé de service, RLS sans règle).
-- Cette mise à jour permet aux comptes SUPERVISION seulement (fonction tdb_profil, 017) de la lire, d'ajouter des lignes
-- de les modifier et de les supprimer directement depuis la page (suppression confirmée sur la ligne, puis « Rétablir »
-- possible tant que la page reste ouverte).
-- Les autres profils (n1, n2) et les comptes sans profil ne voient toujours rien : la vue « Code dealer » du module
-- gateway-dealer continue de passer par la fonction « gateway », sans changement.
--
-- Traçabilité : date et auteur de la dernière modification de chaque ligne (maj_le, maj_par), remplis par la base.

alter table public.code_dealer add column if not exists maj_le  timestamptz;
alter table public.code_dealer add column if not exists maj_par uuid;

create or replace function public.code_dealer_trace() returns trigger
language plpgsql set search_path = public as $$
begin
  new.maj_le := now();
  new.maj_par := auth.uid();
  return new;
end $$;

drop trigger if exists code_dealer_trace on public.code_dealer;
create trigger code_dealer_trace before insert or update on public.code_dealer
  for each row execute function public.code_dealer_trace();

drop policy if exists code_dealer_select on public.code_dealer;
create policy code_dealer_select on public.code_dealer for select to authenticated
  using (public.is_member() and public.tdb_profil() = 'supervision');
drop policy if exists code_dealer_insert on public.code_dealer;
create policy code_dealer_insert on public.code_dealer for insert to authenticated
  with check (public.is_member() and public.tdb_profil() = 'supervision');
drop policy if exists code_dealer_update on public.code_dealer;
create policy code_dealer_update on public.code_dealer for update to authenticated
  using (public.is_member() and public.tdb_profil() = 'supervision')
  with check (public.is_member() and public.tdb_profil() = 'supervision');
drop policy if exists code_dealer_delete on public.code_dealer;
create policy code_dealer_delete on public.code_dealer for delete to authenticated
  using (public.is_member() and public.tdb_profil() = 'supervision');

-- Contrôle (à lancer après) : doit lister les quatre règles code_dealer_select, _insert, _update et _delete
-- select policyname, cmd from pg_policies where tablename = 'code_dealer';
