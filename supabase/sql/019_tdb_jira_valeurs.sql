-- =====================================================================
-- Mise à jour 019 : listes du filtre avancé de la page JIRA du tableau de bord support (support-dashboard-v2, jira.html)
-- À exécuter une seule fois dans Supabase > SQL Editor > New query > coller > Run.
--
-- Jusqu'ici, les listes proposées dans le filtre avancé (rapporteurs, assignés, versions affectées, versions corrigées,
-- produits, clients) étaient construites à partir des tickets chargés et gardées dans le navigateur de chacun.
-- Elles sont maintenant communes à toute l'équipe : chaque chargement de tickets ajoute les valeurs qui manquent, et
-- tout le monde voit la même liste (09/12).
--
-- Une ligne par valeur : type (reporter, assignee, version, fixversion, client, product), valeur (identifiant du compte
-- Jira pour reporter et assignee, sinon le texte lui-même) et libellé affiché (nom de la personne).
-- Volume : quelques centaines à quelques milliers de lignes courtes, négligeable.
--
-- Accès : lecture, ajout et mise à jour du libellé par les membres de l'application (is_member) ; suppression (bouton
-- « Purger les listes ») réservée au profil supervision (tdb_profil, 017), car elle vide la liste de toute l'équipe.
-- Sans cette table, la page JIRA marche quand même (listes gardées dans le navigateur, comme avant).
-- =====================================================================

create table if not exists public.tdb_jira_valeurs (
  type     text not null check (type in ('reporter', 'assignee', 'version', 'fixversion', 'client', 'product')),
  valeur   text not null,
  libelle  text not null,
  ajoute_le timestamptz not null default now(),
  primary key (type, valeur)
);

alter table public.tdb_jira_valeurs enable row level security;

drop policy if exists tdb_jira_valeurs_select on public.tdb_jira_valeurs;
create policy tdb_jira_valeurs_select on public.tdb_jira_valeurs for select to authenticated using (public.is_member());
drop policy if exists tdb_jira_valeurs_insert on public.tdb_jira_valeurs;
create policy tdb_jira_valeurs_insert on public.tdb_jira_valeurs for insert to authenticated with check (public.is_member());
drop policy if exists tdb_jira_valeurs_update on public.tdb_jira_valeurs;
create policy tdb_jira_valeurs_update on public.tdb_jira_valeurs for update to authenticated
  using (public.is_member()) with check (public.is_member());
drop policy if exists tdb_jira_valeurs_delete on public.tdb_jira_valeurs;
create policy tdb_jira_valeurs_delete on public.tdb_jira_valeurs for delete to authenticated
  using (public.is_member() and public.tdb_profil() = 'supervision');

comment on table public.tdb_jira_valeurs is
  'Tableau de bord support, page JIRA : valeurs proposées dans le filtre avancé (rapporteurs, assignés, versions, produits, clients), communes à l''équipe.';
