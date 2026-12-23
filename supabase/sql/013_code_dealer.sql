-- Annuaire des codes dealer (module gateway-dealer du tableau de bord, vue « Code dealer »).
-- Reprise de l'outil « Recherche par code dealer » (Constructeurs.json). Lecture par la fonction « gateway » seulement
-- (clé de service) : RLS activée sans aucune règle, la table n'est pas lisible directement depuis une page.
-- Les DONNÉES ne sont pas dans le dépôt (public) : elles sont chargées avec un script à part, hors dépôt.
create table if not exists public.code_dealer (
  id      bigint generated always as identity primary key,
  code    text not null,           -- un même code peut exister pour plusieurs marques
  societe text not null default '',
  groupe  text not null default '',
  marque  text not null default ''
);
create index if not exists code_dealer_code on public.code_dealer (code);
alter table public.code_dealer enable row level security;
