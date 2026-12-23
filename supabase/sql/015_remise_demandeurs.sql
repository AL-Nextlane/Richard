-- =====================================================================
-- Mise à jour 015 : demandeurs des demandes de remise à disposition de fichiers (module Z-remise du tableau de bord)
-- À exécuter une seule fois dans Supabase > SQL Editor > New query.
--
-- remise_demandeurs : personnes (ou comptes techniques) qui ouvrent ces demandes, rangées par constructeur.
--   La fonction zendesk-tableau (action « remise ») retrouve chacune dans Zendesk par son nom, une seule fois, et
--   enregistre ses identifiants (zendesk_ids : tous les comptes au nom exact). Nom introuvable : noté dans « recherche »
--   et recherché de nouveau au plus une fois par jour.
--   Pour ajouter quelqu'un : Table Editor > remise_demandeurs > Insert row (constructeur, nom ; le reste vide).
--   Plusieurs comptes au même nom : tous gardés (zendesk_ids). Pour ajouter un compte précis : son identifiant dans zendesk_id.
--   La LISTE DES NOMS n'est pas dans ce fichier (dépôt public) : elle est saisie à part, directement dans Supabase.
--
-- Accès : RLS activée SANS AUCUNE RÈGLE. Seule la fonction zendesk-tableau y accède, avec la clé de service que
-- Supabase lui fournit automatiquement. Ni le site ni les comptes utilisateurs ne peuvent lire ou écrire cette table.
-- =====================================================================

create table if not exists public.remise_demandeurs (
  id           bigint generated always as identity primary key,
  constructeur text not null,          -- ex. « Ford »
  nom          text not null,          -- nom exact du demandeur dans Zendesk (majuscules et accents ignorés)
  zendesk_id   bigint,                 -- identifiant Zendesk saisi à la main (facultatif)
  recherche    text,                   -- trouve | plusieurs | introuvable (dernière recherche par nom)
  recherche_le timestamptz,            -- date de la dernière recherche par nom
  unique (constructeur, nom)
);

alter table public.remise_demandeurs enable row level security;

comment on table public.remise_demandeurs is
  'Tableau de bord support : demandeurs des remises à disposition de fichiers (module Z-remise). Lue et complétée par la fonction zendesk-tableau seule (RLS sans règle).';

-- Ajout du 02/12 : une même personne peut avoir PLUSIEURS comptes Zendesk au même nom (ancienne et nouvelle adresse
-- e-mail) ; la fonction les garde tous ici. À exécuter aussi si la table a été créée avant cet ajout.
alter table public.remise_demandeurs add column if not exists zendesk_ids bigint[];
comment on column public.remise_demandeurs.zendesk_ids is 'Comptes Zendesk au nom exact du demandeur (tous gardés), remplis par la fonction';
comment on column public.remise_demandeurs.zendesk_id is 'Compte Zendesk saisi à la main (facultatif), gardé en plus de zendesk_ids';
