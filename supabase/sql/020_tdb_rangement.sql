-- =====================================================================
-- Mise à jour 020 : catégories personnelles et « to do list » du module Z-ouvert (« Mes tickets ») du tableau de bord
-- support (support-dashboard-v2). À exécuter une seule fois dans Supabase > SQL Editor > New query > coller > Run.
--
-- Chaque technicien crée SES catégories (ex. « BMW ») et y range ses tickets à la main (glisser-déposer ou clic droit),
-- et peut cocher un ticket comme fait (ligne rayée). Choix du 10/12 : chacun fait ce qu'il veut, pas de rangement
-- automatique ; la supervision voit les catégories et les cases de chacun, sans pouvoir les modifier.
--
-- Propriétaire = adresse e-mail du compte connecté (la même que celle de l'agent Zendesk) : c'est elle qui relie le
-- compte du tableau de bord à l'agent affiché. Seul le propriétaire écrit ses lignes (contrôlé par la base).
-- Contenu : des numéros de ticket, des noms de catégorie et des cases cochées ; aucun contenu de ticket.
-- Ménage : la page efface les lignes des tickets qui ne sont plus ouverts depuis 30 jours.
-- Sans ces tables, Z-ouvert marche comme avant (sans catégories ni cases).
-- =====================================================================

create table if not exists public.tdb_categories (
  id      uuid primary key default gen_random_uuid(),
  email   text not null default lower(auth.jwt() ->> 'email'),   -- propriétaire
  nom     text not null check (length(nom) between 1 and 60),
  couleur text,
  ordre   int  not null default 0,
  cree_le timestamptz not null default now()
);
create index if not exists tdb_categories_email on public.tdb_categories (email);

create table if not exists public.tdb_tickets_perso (
  email        text   not null default lower(auth.jwt() ->> 'email'), -- propriétaire
  ticket_id    bigint not null,                                          -- numéro du ticket Zendesk
  categorie_id uuid   references public.tdb_categories (id) on delete set null,
  fait         boolean not null default false,                           -- case cochée (ligne rayée)
  maj_le       timestamptz not null default now(),
  primary key (email, ticket_id)
);

alter table public.tdb_categories    enable row level security;
alter table public.tdb_tickets_perso enable row level security;

-- Lecture : ses propres lignes, ou toutes pour la supervision. Écriture : ses propres lignes seulement.
drop policy if exists tdb_categories_select on public.tdb_categories;
create policy tdb_categories_select on public.tdb_categories for select to authenticated
  using (public.is_member() and (email = lower(auth.jwt() ->> 'email') or public.tdb_profil() = 'supervision'));
drop policy if exists tdb_categories_insert on public.tdb_categories;
create policy tdb_categories_insert on public.tdb_categories for insert to authenticated
  with check (public.is_member() and email = lower(auth.jwt() ->> 'email'));
drop policy if exists tdb_categories_update on public.tdb_categories;
create policy tdb_categories_update on public.tdb_categories for update to authenticated
  using (public.is_member() and email = lower(auth.jwt() ->> 'email'))
  with check (public.is_member() and email = lower(auth.jwt() ->> 'email'));
drop policy if exists tdb_categories_delete on public.tdb_categories;
create policy tdb_categories_delete on public.tdb_categories for delete to authenticated
  using (public.is_member() and email = lower(auth.jwt() ->> 'email'));

drop policy if exists tdb_tickets_perso_select on public.tdb_tickets_perso;
create policy tdb_tickets_perso_select on public.tdb_tickets_perso for select to authenticated
  using (public.is_member() and (email = lower(auth.jwt() ->> 'email') or public.tdb_profil() = 'supervision'));
drop policy if exists tdb_tickets_perso_insert on public.tdb_tickets_perso;
create policy tdb_tickets_perso_insert on public.tdb_tickets_perso for insert to authenticated
  with check (public.is_member() and email = lower(auth.jwt() ->> 'email'));
drop policy if exists tdb_tickets_perso_update on public.tdb_tickets_perso;
create policy tdb_tickets_perso_update on public.tdb_tickets_perso for update to authenticated
  using (public.is_member() and email = lower(auth.jwt() ->> 'email'))
  with check (public.is_member() and email = lower(auth.jwt() ->> 'email'));
drop policy if exists tdb_tickets_perso_delete on public.tdb_tickets_perso;
create policy tdb_tickets_perso_delete on public.tdb_tickets_perso for delete to authenticated
  using (public.is_member() and email = lower(auth.jwt() ->> 'email'));

comment on table public.tdb_categories is
  'Tableau de bord support, Z-ouvert : catégories personnelles de chaque technicien (propriétaire = e-mail).';
comment on table public.tdb_tickets_perso is
  'Tableau de bord support, Z-ouvert : catégorie et case « fait » de chaque ticket, par technicien (propriétaire = e-mail).';
