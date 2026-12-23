-- =====================================================================
-- Mise à jour 022 : catégories et cases « fait » aussi dans « Mes tickets en pause » et « Mes rapports de bug »
-- (tableau de bord support, support-dashboard-v2). À lancer APRÈS la 020, une seule fois :
-- Supabase > SQL Editor > New query > coller > Run.
--
-- Choix du 14/12 : chaque module a SES catégories (colonne « module » de tdb_categories). Les catégories déjà créées
-- restent dans « Mes tickets » (valeur par défaut). Un ticket Zendesk garde une seule ligne dans tdb_tickets_perso :
-- s'il passe en pause, il arrive dans « Sans catégorie » du module pause.
-- Les bugs Jira ont une clé texte (ex. ABC-123) : nouvelle table tdb_bugs_perso, mêmes règles que tdb_tickets_perso
-- (seul le propriétaire écrit ses lignes, la supervision les lit).
-- Contenu : des noms de catégorie, des numéros de ticket et des clés de bug ; aucun contenu de ticket.
-- =====================================================================

alter table public.tdb_categories add column if not exists module text not null default 'tickets-zendesk';
alter table public.tdb_categories drop constraint if exists tdb_categories_module_check;
alter table public.tdb_categories add constraint tdb_categories_module_check
  check (module in ('tickets-zendesk', 'tickets-pause', 'bugs-jira'));

create table if not exists public.tdb_bugs_perso (
  email        text not null default lower(auth.jwt() ->> 'email'),  -- propriétaire
  cle          text not null check (cle ~ '^[A-Z][A-Z0-9_]*-[0-9]+$'), -- clé du bug Jira
  categorie_id uuid references public.tdb_categories (id) on delete set null,
  fait         boolean not null default false,
  maj_le       timestamptz not null default now(),
  primary key (email, cle)
);

alter table public.tdb_bugs_perso enable row level security;

drop policy if exists tdb_bugs_perso_select on public.tdb_bugs_perso;
create policy tdb_bugs_perso_select on public.tdb_bugs_perso for select to authenticated
  using (public.is_member() and (email = lower(auth.jwt() ->> 'email') or public.tdb_profil() = 'supervision'));
drop policy if exists tdb_bugs_perso_insert on public.tdb_bugs_perso;
create policy tdb_bugs_perso_insert on public.tdb_bugs_perso for insert to authenticated
  with check (public.is_member() and email = lower(auth.jwt() ->> 'email'));
drop policy if exists tdb_bugs_perso_update on public.tdb_bugs_perso;
create policy tdb_bugs_perso_update on public.tdb_bugs_perso for update to authenticated
  using (public.is_member() and email = lower(auth.jwt() ->> 'email'))
  with check (public.is_member() and email = lower(auth.jwt() ->> 'email'));
drop policy if exists tdb_bugs_perso_delete on public.tdb_bugs_perso;
create policy tdb_bugs_perso_delete on public.tdb_bugs_perso for delete to authenticated
  using (public.is_member() and email = lower(auth.jwt() ->> 'email'));

comment on table public.tdb_bugs_perso is
  'Tableau de bord support, Mes rapports de bug : catégorie et case « fait » de chaque bug Jira, par technicien (propriétaire = e-mail).';

-- Contrôle : catégories par module
select module, count(*) as categories from public.tdb_categories group by module order by module;
