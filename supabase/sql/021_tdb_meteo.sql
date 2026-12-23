-- =====================================================================
-- Mise à jour 021 : clients du module Météo du tableau de bord support (support-dashboard-v2).
-- À exécuter une seule fois dans Supabase > SQL Editor > New query > coller > Run.
--
-- Une seule liste pour toute l'équipe (choix du 11/12). Tout membre la lit ; seule la supervision ajoute, renomme
-- ou retire un client (contrôlé par la base). Un client peut avoir plusieurs groupes Zendesk (codes grp_c) : la
-- Météo additionne leurs tickets non pris en charge.
-- Contenu : des noms de clients et des codes de groupe Zendesk ; aucun contenu de ticket.
-- Sert aussi à la liste des clients du module Z-TCP. Sans cette table, les deux listes sont vides.
-- =====================================================================

create table if not exists public.tdb_meteo_clients (
  id     uuid primary key default gen_random_uuid(),
  nom    text not null check (length(nom) between 1 and 60),
  codes  text[] not null check (cardinality(codes) between 1 and 10
                                and array_to_string(codes, ',') ~ '^grp_c[0-9]+(,grp_c[0-9]+)*$'),
  maj_le timestamptz not null default now()
);

alter table public.tdb_meteo_clients enable row level security;

drop policy if exists tdb_meteo_clients_select on public.tdb_meteo_clients;
create policy tdb_meteo_clients_select on public.tdb_meteo_clients for select to authenticated
  using (public.is_member());
drop policy if exists tdb_meteo_clients_insert on public.tdb_meteo_clients;
create policy tdb_meteo_clients_insert on public.tdb_meteo_clients for insert to authenticated
  with check (public.is_member() and public.tdb_profil() = 'supervision');
drop policy if exists tdb_meteo_clients_update on public.tdb_meteo_clients;
create policy tdb_meteo_clients_update on public.tdb_meteo_clients for update to authenticated
  using (public.is_member() and public.tdb_profil() = 'supervision')
  with check (public.is_member() and public.tdb_profil() = 'supervision');
drop policy if exists tdb_meteo_clients_delete on public.tdb_meteo_clients;
create policy tdb_meteo_clients_delete on public.tdb_meteo_clients for delete to authenticated
  using (public.is_member() and public.tdb_profil() = 'supervision');

-- Aucun client dans ce fichier (dépôt public) : la liste de départ est ajoutée à part, dans Supabase, ou avec le
-- bouton « Clients… » du module Météo.

-- Contrôle : clients enregistrés
select nom, codes from public.tdb_meteo_clients order by nom;
