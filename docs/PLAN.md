# Plan de travail

## Séance du 1er décembre 2026

1. ✅ **Fait le 30/11 au soir** (lien retiré, champs et groupes gardés 10 min en mémoire, lectures en parallèle). **Réduire ce qui vient de Zendesk pour l'affichage**
   - Alléger la réponse de la fonction `zendesk-tableau` (dépôt Affectation-tickets) : ne plus renvoyer `lien` (le front le reconstruit à partir de l'`id`), ne demander les noms (demandeurs, organisations, groupes) que pour les colonnes affichées.
   - Moins d'appels Zendesk = réponse plus rapide.

2. ✅ **Fait le 30/11 au soir : module Z-TCP** (liste de clients dans l'en-tête du module + saisie d'un code grp_c ; action `client`). Reste : la liste des clients à suivre. **Module « tickets non pris en charge d'un client »**
   - Choisir un client (organisation Zendesk) et afficher ses tickets non assignés.
   - Piste : nouvelle action `client` dans `zendesk-tableau`, recherche `type:ticket organization:<id> assignee:none status<solved`, et recherche d'organisation par nom pour le choix.
   - Enregistrer quelques clients favoris et passer rapidement de l'un à l'autre (stockage Supabase pour les retrouver sur tous les postes, ou navigateur pour plus de simplicité).

3. **Zendesk et Jira côte à côte**
   - Deux colonnes : tickets Zendesk à gauche, tickets Jira à droite, filtrées sur le même client.
   - Les colonnes passent l'une sous l'autre sur un écran étroit.

4. ✅ **Fait le 30/11 au soir** (champ `apercu`, 250 caractères ; bulle après 400 ms sur les lignes de Z-ouvert et Z-pause). **Aperçu de la description au survol** (comme dans Zendesk)
   - La recherche Zendesk renvoie déjà `description` (premier message) : en renvoyer seulement les 200 à 300 premiers caractères, sans retours à la ligne superflus.
   - Infobulle au survol d'une ligne, avec un court délai pour éviter le clignotement.

## Plus tard

- **Migrer l'ancien outil Jira (`E:\Dev\support-dashboard`, hébergé sur Render) vers Supabase**, sous un nouveau nom à choisir.
  - `/api/bugs` devient la fonction `jira` enrichie (filtres statuts, assignés, rapporteurs, versions, client, produit, période, liste des rapporteurs de l'équipe). Pagination côté page : une page de 100 bugs par appel avec `nextPageToken`, pour respecter les limites des fonctions gratuites.
  - `/api/zendesk` (tickets fermés par technicien) devient une action de `zendesk-tableau`.
  - `/api/config`, le PIN et `config.json` disparaissent, remplacés par la connexion Supabase et les secrets.
  - La page (`public/index.html`) est hébergée sur GitHub Pages : page séparée dans ce site, ou intégrée au tableau de bord (à décider).
  - Ensuite : arrêter Render, retirer le jeton de ses variables, régénérer le jeton Jira.
  - Raison de sécurité : sur Render, `GET /api/config` renvoie le jeton Jira à quiconque ouvre l'adresse (le PIN n'est vérifié que dans la page).

## Rappel : aperçu de la description dans le programme d'affectation (Affectation-tickets)

Demandé le 30/11/2026. Afficher le début de la description quand on survole un ticket, **uniquement dans la vue Tickets avant affectation**.

- Aujourd'hui, la description n'est stockée nulle part : il faut la lire dans Zendesk à l'affichage.
- Fonction : action en lecture seule, qui reçoit des numéros de ticket et renvoie les 300 premiers caractères de chaque description (`/api/v2/tickets/show_many.json`, 100 tickets par appel).
  - Recommandé : nouvelle petite fonction `zendesk-apercu`, indépendante du tableau de bord et de `zendesk-verif`. Autre possibilité : une action `apercu` dans `zendesk-tableau` (même code que le point 4 ci-dessus).
- Page (`index.html`, `renderTickets` / `cellHTML`) : au premier survol, charger en une fois les aperçus des tickets de la vue, puis les garder en mémoire dans le navigateur. Les afficher dans une infobulle après un court délai ; elle remplace l'infobulle native du sujet.
- Ne pas enregistrer les descriptions dans Supabase (données clients). Un ticket sans numéro Zendesk n'a pas d'aperçu.
- Ne pas modifier `zendesk-verif`.

## Règles à respecter

- Ne jamais changer les couleurs des statuts Jira ; statuts en étiquettes, points de couleur réservés aux pôles.
- Thème sombre quasi noir et sobre (pas de bleu nuit ni de dégradés).
- `zendesk-tableau` reste en lecture seule ; ne pas toucher à `zendesk-verif`.
