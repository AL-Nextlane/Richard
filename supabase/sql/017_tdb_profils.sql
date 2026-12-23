-- =====================================================================
-- Mise à jour 017 : profils du tableau de bord support (support-dashboard-v2) : supervision, N1, N2
-- À exécuter dans Supabase > SQL Editor > New query (APRÈS 016_tdb_agents_masques.sql). Sans danger si relancé.
--
-- tdb_profils : profil de chaque compte (un compte = un utilisateur Supabase, déjà membre de l'application : table
--   members). Sans ligne ici, le compte est traité comme « n1 » (le moins de droits).
--   - supervision : tous les modules, liste des techniciens visible (peut afficher n'importe quel technicien),
--                   règle les mises en page par défaut des profils et la liste des techniciens masqués ;
--   - n1, n2      : modules ouverts à tous seulement, ne voit que SES tickets (liste des techniciens cachée).
--   Le compte est relié à Zendesk et à Jira par son adresse e-mail : elle doit être la même que dans Zendesk.
--   Pour donner un profil : Table Editor > tdb_profils > Insert row (user_id du compte, profil).
--   Ou en SQL (remplacer l'adresse) :
--     insert into public.tdb_profils (user_id, profil)
--     select id, 'supervision' from auth.users where email = 'prenom.nom@exemple.com'
--     on conflict (user_id) do update set profil = excluded.profil;
--
-- tdb_defauts : mise en page par défaut de chaque profil (modules affichés, disposition, largeurs, colonnes, hauteurs),
--   enregistrée depuis le tableau de bord par un compte supervision (menu Modules ▾). Ne contient aucune donnée
--   client : seulement des noms de modules et de colonnes et des tailles. Chaque personne peut ensuite arranger sa
--   propre grille (gardée dans son navigateur) ; « Tout remettre par défaut » revient à celle de son profil.
--
-- Les fonctions zendesk-tableau et jira lisent le profil (fonction tdb_profil) pour bloquer côté serveur ce qui est
-- réservé à la supervision : tickets d'un autre technicien, module Incohérence Zendesk/Jira.
-- =====================================================================

create table if not exists public.tdb_profils (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  profil     text not null default 'n1' check (profil in ('supervision', 'n1', 'n2')),
  maj_le     timestamptz not null default now()
);
alter table public.tdb_profils enable row level security;

-- Profil du compte connecté (« n1 » s'il n'en a pas) ; utilisée par les règles ci-dessous et par les fonctions
create or replace function public.tdb_profil() returns text
language sql stable security definer set search_path = public as $$
  select coalesce((select profil from public.tdb_profils where user_id = auth.uid()), 'n1');
$$;
grant execute on function public.tdb_profil() to authenticated;

-- Lecture : son propre profil ; la supervision et les admins voient tout. Écriture : admins (ou Table Editor).
drop policy if exists tdb_profils_select on public.tdb_profils;
create policy tdb_profils_select on public.tdb_profils for select to authenticated
  using (user_id = auth.uid() or public.tdb_profil() = 'supervision' or public.is_admin());
drop policy if exists tdb_profils_write on public.tdb_profils;
create policy tdb_profils_write on public.tdb_profils for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

comment on table public.tdb_profils is
  'Tableau de bord support : profil de chaque compte (supervision, n1, n2). Sans ligne : n1.';

create table if not exists public.tdb_defauts (
  profil     text primary key check (profil in ('supervision', 'n1', 'n2')),
  mise_en_page jsonb not null,                    -- { grille: { disposition, largeurs }, colonnes, largeurs, hauteur }
  maj_le     timestamptz not null default now(),
  maj_par    uuid default auth.uid()
);
alter table public.tdb_defauts enable row level security;

drop policy if exists tdb_defauts_select on public.tdb_defauts;
create policy tdb_defauts_select on public.tdb_defauts for select to authenticated using (public.is_member());
drop policy if exists tdb_defauts_insert on public.tdb_defauts;
create policy tdb_defauts_insert on public.tdb_defauts for insert to authenticated with check (public.tdb_profil() = 'supervision');
drop policy if exists tdb_defauts_update on public.tdb_defauts;
create policy tdb_defauts_update on public.tdb_defauts for update to authenticated
  using (public.tdb_profil() = 'supervision') with check (public.tdb_profil() = 'supervision');

comment on table public.tdb_defauts is
  'Tableau de bord support : mise en page par défaut de chaque profil, enregistrée par la supervision. Aucune donnée client.';

-- Techniciens masqués (016) : désormais réservés à la supervision (la liste n'est visible que d'elle)
drop policy if exists tdb_agents_masques_insert on public.tdb_agents_masques;
create policy tdb_agents_masques_insert on public.tdb_agents_masques for insert to authenticated with check (public.tdb_profil() = 'supervision');
drop policy if exists tdb_agents_masques_delete on public.tdb_agents_masques;
create policy tdb_agents_masques_delete on public.tdb_agents_masques for delete to authenticated using (public.tdb_profil() = 'supervision');
