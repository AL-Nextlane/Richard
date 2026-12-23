-- =====================================================================
-- Mise à jour 024 : demandes de priorisation (formulaire des CSM / commerciaux → module de Richard)
-- À exécuter une seule fois dans Supabase > SQL Editor > New query.
--
-- Circuit (décidé le 22/12) :
--   1. Le formulaire (page ouverte, sans compte) appelle la fonction zendesk-tableau, action « demande_envoyer ».
--      La fonction vérifie le ticket dans Zendesk (il ne doit pas être déjà pris) et enregistre la demande
--      « a_confirmer » avec un jeton de confirmation (seule son empreinte SHA-256 est gardée ici).
--   2. Le demandeur reçoit un e-mail (Resend) avec un lien ; le clic appelle « demande_confirmer » → « en_attente ».
--      Une demande non confirmée au bout de 24 h est effacée par la fonction.
--   3. Dans Richard, la supervision accepte (tag ticket_challenge posé sur le ticket) ou refuse (avec une raison) ;
--      le demandeur reçoit la réponse par e-mail.
--
-- Accès : RLS activé SANS aucune règle → ni les visiteurs du formulaire ni les membres ne lisent la table
-- directement. Seule la fonction zendesk-tableau (clé de service) lit et écrit, et ne renvoie au tableau de bord
-- que ce qu'il faut. Données personnelles : nom, e-mail professionnel et fonction du demandeur ; effacées
-- 12 mois après la décision (voir la purge dans la fonction).
-- =====================================================================

create table if not exists public.tdb_demandes_prio (
  id             uuid primary key default gen_random_uuid(),
  cree_le        timestamptz not null default now(),
  statut         text not null default 'a_confirmer'
                 check (statut in ('a_confirmer', 'en_attente', 'acceptee', 'refusee')),
  jeton_hash     text,                          -- empreinte du jeton de confirmation (effacée après confirmation)
  confirme_le    timestamptz,
  -- Demandeur
  nom            text not null check (char_length(nom) between 2 and 120),
  email          text not null check (char_length(email) <= 200),
  fonction       text not null check (char_length(fonction) <= 80),
  langue         text not null default 'fr' check (langue in ('fr', 'en')),
  -- Demande (valeurs en français, quelle que soit la langue de la page)
  produit        text not null default 'I''CAR DMS',
  ticket_id      bigint not null check (ticket_id > 0),
  motif          text not null check (char_length(motif) <= 80),
  urgence        text not null check (urgence in ('Haute', 'Critique')),
  etendue        text check (char_length(etendue) <= 80),
  pourquoi       text not null check (char_length(pourquoi) between 1 and 1000),
  source         text not null check (char_length(source) <= 80),
  contact        text check (char_length(contact) <= 120),
  canal          text check (char_length(canal) <= 40),
  -- Décision
  traite_par     text,                          -- e-mail du compte supervision qui a décidé
  traite_le      timestamptz,
  raison         text check (char_length(raison) <= 1000), -- raison du refus (ou mot ajouté à l'acceptation)
  mail_envoye_le timestamptz,                   -- e-mail de décision parti
  mail_erreur    text                           -- dernier échec d'envoi, pour le signaler dans Richard
);

create index if not exists tdb_demandes_prio_statut on public.tdb_demandes_prio (statut, cree_le desc);
create index if not exists tdb_demandes_prio_email on public.tdb_demandes_prio (lower(email), cree_le desc);
create index if not exists tdb_demandes_prio_ticket on public.tdb_demandes_prio (ticket_id);

alter table public.tdb_demandes_prio enable row level security;
-- Volontairement aucune règle (policy) : seule la clé de service de la fonction passe.

comment on table public.tdb_demandes_prio is
  'Demandes de priorisation (formulaire CSM / commerciaux). Lue et écrite uniquement par les fonctions zendesk-tableau (formulaire, liste) et zendesk-affecter (décision).';

-- 23/12 : plus de minimum de 30 caractères pour l'explication (« pourquoi »). « create table if not exists » ne modifie
-- pas une table déjà créée : la contrainte est donc remplacée ici (sans effet si elle est déjà à jour).
alter table public.tdb_demandes_prio drop constraint if exists tdb_demandes_prio_pourquoi_check;
alter table public.tdb_demandes_prio add constraint tdb_demandes_prio_pourquoi_check check (char_length(pourquoi) between 1 and 1000);
