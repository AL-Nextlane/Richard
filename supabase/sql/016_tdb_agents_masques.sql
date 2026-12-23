-- =====================================================================
-- Mise à jour 016 : techniciens masqués dans la liste des agents du tableau de bord support (support-dashboard-v2)
-- À exécuter une seule fois dans Supabase > SQL Editor > New query.
--
-- La liste des agents (en haut à gauche) vient des membres des groupes Zendesk N1, N2 et CE. Cette table ne contient
-- que les identifiants Zendesk des techniciens à NE PAS proposer dans cette liste (bouton ⚙ à côté de la liste).
-- Rien n'est supprimé de Zendesk : pour réafficher quelqu'un, recocher son nom (ou supprimer sa ligne ici).
-- Commune à toute l'équipe (choix du 02/12 : tout est visible par tout le monde ; à revoir avec les comptes).
-- Aucun nom n'est enregistré ici : seulement l'identifiant Zendesk.
--
-- Accès : lecture, ajout et suppression par les membres de l'application (fonction is_member), comme les autres
-- tables partagées de l'application. Sans cette table, le tableau de bord marche quand même (aucun technicien masqué).
-- =====================================================================

create table if not exists public.tdb_agents_masques (
  zendesk_id text primary key,                      -- identifiant Zendesk du technicien masqué
  masque_le  timestamptz not null default now(),
  masque_par uuid default auth.uid()                -- compte qui l'a masqué
);

alter table public.tdb_agents_masques enable row level security;

drop policy if exists tdb_agents_masques_select on public.tdb_agents_masques;
create policy tdb_agents_masques_select on public.tdb_agents_masques for select to authenticated using (public.is_member());
drop policy if exists tdb_agents_masques_insert on public.tdb_agents_masques;
create policy tdb_agents_masques_insert on public.tdb_agents_masques for insert to authenticated with check (public.is_member());
drop policy if exists tdb_agents_masques_delete on public.tdb_agents_masques;
create policy tdb_agents_masques_delete on public.tdb_agents_masques for delete to authenticated using (public.is_member());

comment on table public.tdb_agents_masques is
  'Tableau de bord support : techniciens (identifiant Zendesk) à ne pas proposer dans la liste des agents. Réversible.';
