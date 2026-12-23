# Richard

Tableau de bord du support : suivi des tickets Zendesk et des bugs Jira, demandes de priorité, version de la DMS Gateway et codes dealer.

Pages statiques (HTML, CSS et JavaScript sans compilation) servies par GitHub Pages, avec Supabase pour les comptes, la base et les fonctions.

## Contenu

| Chemin | Rôle |
|---|---|
| `index.html` | Le tableau de bord |
| `demande-priorite.html` | Formulaire public de demande de priorité sur un ticket |
| `jira.html` | Page Atlassian, affichée dans le tableau de bord |
| `incoherence_Zendesk-JIRA_v3.html` | Le module « Incohérence Zendesk/Jira » seul |
| `supabase/functions/` | Les Edge Functions : `gateway`, `jira`, `zendesk-affecter`, `zendesk-tableau`, `zendesk-verif` |
| `maquettes/` | Maquettes d'écrans |
| `docs/` | Notes de conception |

L'application d'affectation des tickets a son propre dépôt ; elle utilise la même base Supabase et les mêmes fonctions.

## Déploiement

- **Pages** : un push sur `main` publie le site avec GitHub Pages.
- **Fonctions** : à redéployer dans Supabase après chaque modification de `supabase/functions/<nom>/index.ts`.
- **SQL** : les scripts SQL sont gardés en local, non publiés ; chacun s'exécute une fois dans le SQL Editor de Supabase.

## Secrets

Aucun secret dans ce dépôt. Les clés (Zendesk, Jira, e-mails, AutoUpdater du Gateway) sont dans les secrets des Edge Functions de Supabase. La clé anon présente dans les pages est publique par nature ; l'accès aux données est contrôlé par les règles RLS et les fonctions.

Fichiers locaux jamais publiés (voir `.gitignore`) : `CLAUDE.md`, `reponses`, `config.json`, `updSettings.json`, `supabase/sql/`, `supabase/outils/`.
