# Plan de travail

## Séance du 1er décembre 2026

1. **Réduire ce qui vient de Zendesk pour l'affichage**
   - Alléger la réponse de la fonction `zendesk-tableau` (dépôt Affectation-tickets) : ne plus renvoyer `lien` (le front le reconstruit à partir de l'`id`), ne demander les noms (demandeurs, organisations, groupes) que pour les colonnes affichées.
   - Moins d'appels Zendesk = réponse plus rapide.

2. **Module « tickets non pris en charge d'un client »**
   - Choisir un client (organisation Zendesk) et afficher ses tickets non assignés.
   - Piste : nouvelle action `client` dans `zendesk-tableau`, recherche `type:ticket organization:<id> assignee:none status<solved`, et recherche d'organisation par nom pour le choix.
   - Enregistrer quelques clients favoris et passer rapidement de l'un à l'autre (stockage Supabase pour les retrouver sur tous les postes, ou navigateur pour plus de simplicité).

3. **Zendesk et Jira côte à côte**
   - Deux colonnes : tickets Zendesk à gauche, tickets Jira à droite, filtrées sur le même client.
   - Les colonnes passent l'une sous l'autre sur un écran étroit.

4. **Aperçu de la description au survol** (comme dans Zendesk)
   - La recherche Zendesk renvoie déjà `description` (premier message) : en renvoyer seulement les 200 à 300 premiers caractères, sans retours à la ligne superflus.
   - Infobulle au survol d'une ligne, avec un court délai pour éviter le clignotement.

## Règles à respecter

- Ne jamais changer les couleurs des statuts Jira ; statuts en étiquettes, points de couleur réservés aux pôles.
- Thème sombre quasi noir et sobre (pas de bleu nuit ni de dégradés).
- `zendesk-tableau` reste en lecture seule ; ne pas toucher à `zendesk-verif`.
