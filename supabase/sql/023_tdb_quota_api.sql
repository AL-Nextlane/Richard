-- =====================================================================
-- Mise à jour 023 : historique du quota de l'API Zendesk (tableau de bord support, support-dashboard-v2)
-- À exécuter une seule fois dans Supabase > SQL Editor > New query.
--
-- Le compte Zendesk a un nombre limité de requêtes par minute (ex. 700), partagé par TOUTES les intégrations.
-- Chaque réponse des fonctions zendesk-tableau et zendesk-verif indique ce qu'il reste dans la minute en cours.
-- Le tableau de bord enregistre ici, pour chaque minute, le reste LE PLUS BAS qu'il a vu (une ligne par minute,
-- tous postes confondus), pour repérer les pics après coup.
-- Limite : on ne voit que les minutes où quelqu'un a le tableau de bord ouvert et où il lit Zendesk.
--
-- Accès : lecture par les membres ; écriture seulement par la fonction tdb_noter_quota ci-dessous (pas d'écriture
-- directe dans la table). Les lignes de plus de 90 jours sont effacées au fil de l'eau par cette même fonction.
-- Aucune donnée client ni personnelle : une heure et des nombres.
-- =====================================================================

create table if not exists public.tdb_quota_api (
  minute     timestamptz primary key,            -- début de la minute (heure du serveur Zendesk vue par la fonction)
  limite     integer not null check (limite > 0), -- requêtes permises par minute
  reste_min  integer not null check (reste_min >= 0), -- plus petit reste vu pendant cette minute
  releves    integer not null default 1          -- nombre de mesures reçues pendant cette minute
);

alter table public.tdb_quota_api enable row level security;

drop policy if exists tdb_quota_api_select on public.tdb_quota_api;
create policy tdb_quota_api_select on public.tdb_quota_api for select to authenticated using (public.is_member());

create or replace function public.tdb_noter_quota(p_maj timestamptz, p_limite integer, p_reste integer)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_member() then raise exception 'réservé aux membres'; end if;
  if p_maj is null or p_limite is null or p_reste is null or p_limite <= 0 or p_reste < 0 or p_reste > p_limite
     or p_maj > now() + interval '5 minutes' or p_maj < now() - interval '1 day' then return; end if;
  insert into public.tdb_quota_api as q (minute, limite, reste_min)
    values (date_trunc('minute', p_maj), p_limite, p_reste)
  on conflict (minute) do update
    set reste_min = least(q.reste_min, excluded.reste_min), limite = excluded.limite, releves = q.releves + 1;
  -- Ménage : au plus 90 jours d'historique
  delete from public.tdb_quota_api where minute < now() - interval '90 days';
end $$;

revoke all on function public.tdb_noter_quota(timestamptz, integer, integer) from public, anon;
grant execute on function public.tdb_noter_quota(timestamptz, integer, integer) to authenticated;

comment on table public.tdb_quota_api is
  'Tableau de bord support : plus petit reste du quota API Zendesk par minute (90 jours). Écrit par tdb_noter_quota.';

-- Exemples de lecture :
--   Les 20 minutes les plus chargées des 7 derniers jours :
--     select minute at time zone 'Europe/Paris' as heure, reste_min, limite, limite - reste_min as utilisees
--     from tdb_quota_api where minute > now() - interval '7 days' order by reste_min asc limit 20;
--   Minimum par heure aujourd'hui :
--     select date_trunc('hour', minute at time zone 'Europe/Paris') as heure, min(reste_min) as reste_min
--     from tdb_quota_api where minute > date_trunc('day', now()) group by 1 order by 1;
