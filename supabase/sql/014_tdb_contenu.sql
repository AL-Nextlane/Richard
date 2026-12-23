-- =====================================================================
-- Mise à jour 014 : données Zendesk AVEC CONTENU CLIENT partagées par l'équipe (fonction zendesk-tableau)
-- À exécuter une seule fois dans Supabase > SQL Editor > New query.
--
-- Séparées de tdb_memoire, qui ne contient aucun contenu client (voir 012).
--
-- tdb_bulles : dernier commentaire d'un ticket (bulle au survol du tableau de bord, modules TCP et Prio), lu une
--              seule fois dans Zendesk pour toute l'équipe tant que le ticket ne change pas (même date de mise à jour).
--              Contient : 400 caractères au plus du dernier commentaire, nom de son auteur.
--              Les lignes de plus de 7 jours sont effacées par la fonction elle-même (ménage à l'écriture).
--              Les tickets de l'agent (Mes tickets, Mes tickets en pause) n'y sont pas enregistrés.
--
-- tdb_listes : dernière réponse de listes de tickets communes à l'équipe, gardée 2 minutes pour ne pas relire Zendesk
--              pour chaque personne. Une ligne par liste (cle), remplacée à chaque relecture (pas d'accumulation).
--   - cle « prio:24h » : tickets prioritaires sans agent mis en prioritaire depuis moins de 24 h (module Prio)
--   - cle « prio:tous » : tous les tickets prioritaires sans agent (bouton « Tous » du module Prio)
--   - cle « remise » : demandes de remise à disposition (module Remises à disposition)
--   - cle « pauses » : tickets en pause N1, N2, CE de tous les agents (module Pauses à lever, bouton « Analyser »)
--   Contient : sujet, début de la description, organisation, demandeur… des tickets de la liste.
--
-- Accès : RLS activée SANS AUCUNE RÈGLE. Seule la fonction zendesk-tableau y accède, avec la clé de service que
-- Supabase lui fournit automatiquement. Ni le site ni les comptes utilisateurs ne peuvent lire ou écrire ces tables.
-- Sans ces tables, la fonction marche quand même (elle relit Zendesk, ou garde en mémoire de l'instance).
-- =====================================================================

create table if not exists public.tdb_bulles (
  ticket_id bigint primary key,                  -- numéro du ticket Zendesk
  maj_le    timestamptz not null,                -- date de mise à jour du ticket au moment de la lecture
  derniere  jsonb,                               -- { auteur, role, publique, le, texte } ou null (aucun commentaire)
  lu_le     timestamptz not null default now()   -- heure de la lecture dans Zendesk (sert au ménage)
);

alter table public.tdb_bulles enable row level security;

comment on table public.tdb_bulles is
  'Tableau de bord support : dernier commentaire des tickets TCP et Prio (texte client, 7 jours au plus). Écrite et lue par la fonction zendesk-tableau seule (RLS sans règle).';

create table if not exists public.tdb_listes (
  cle    text primary key,                     -- nom de la liste (ex. « prio:24h »)
  maj    timestamptz not null default now(),   -- heure de la lecture dans Zendesk
  valeur jsonb not null                        -- réponse complète de la fonction pour cette liste
);

alter table public.tdb_listes enable row level security;

comment on table public.tdb_listes is
  'Tableau de bord support : listes de tickets communes à l''équipe (contenu client), gardées 2 minutes. Écrite et lue par la fonction zendesk-tableau seule (RLS sans règle).';
