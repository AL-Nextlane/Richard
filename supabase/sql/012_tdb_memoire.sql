-- =====================================================================
-- Mise à jour 012 : mémoire partagée du tableau de bord support (fonction zendesk-tableau)
-- À exécuter une seule fois dans Supabase > SQL Editor > New query.
--
-- tdb_memoire : lectures Zendesk communes à toute l'équipe, gardées quelques instants pour ne pas les refaire
--               pour chaque personne. Une ligne par donnée (cle), avec l'heure de lecture (maj).
--   - cle « non_pris » : liste des tickets SANS AGENT, New ou Open, des groupes N1, N2 et CE, réduite à
--     [numéro du ticket, organisation, groupe, statut]. AUCUN contenu client (ni sujet, ni description).
--     Relue dans Zendesk au plus une fois par minute, et seulement quand quelqu'un ouvre le module Z-TCP.
--
-- Accès : RLS activée SANS AUCUNE RÈGLE. Seule la fonction zendesk-tableau y accède, avec la clé de service que
-- Supabase lui fournit automatiquement. Ni le site ni les comptes utilisateurs ne peuvent lire ou écrire cette table.
-- =====================================================================

create table if not exists public.tdb_memoire (
  cle    text primary key,                     -- nom de la donnée (ex. « non_pris »)
  maj    timestamptz not null default now(),   -- heure de la lecture dans Zendesk
  valeur jsonb not null                        -- donnée elle-même
);

alter table public.tdb_memoire enable row level security;

comment on table public.tdb_memoire is
  'Tableau de bord support : lectures Zendesk partagées par toute l''équipe (sans contenu client). Écrite et lue par la fonction zendesk-tableau seule (RLS sans règle).';
