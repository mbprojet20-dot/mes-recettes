# Mes recettes

Carnet de recettes pour Android, à ouvrir dans Chrome et à installer sur l'écran d'accueil.

- Photo d'une recette (même manuscrite), ou import PDF, Word (.docx), Excel ou CSV : la recette est lue par Claude, rangée par catégorie, puis vérifiée avant l'enregistrement.
- Calcul automatique des quantités selon le nombre de couverts.
- Notes écrites ou dictées (reconnaissance vocale de Chrome), avec correction par Claude.
- Les recettes restent sur le téléphone (IndexedDB). Sauvegarde et restauration depuis les Réglages.
- La clé API Claude de l'utilisateur est gardée uniquement sur le téléphone.

Mise à jour : modifier les fichiers, puis changer `VERSION` dans `sw.js`.

## Mes cours (dossier `cours/`)

Appli séparée pour ranger des cours : https://mbprojet20-dot.github.io/mes-recettes/cours/

- Import de PDF et de Word, plusieurs à la fois : le document est gardé tel quel et s'ouvre dans l'appli. Le texte est extrait sur le téléphone pour la recherche ; Claude ne fait que le titre, le thème et le résumé.
- Photos de cahier et PDF scannés : transcrits par Claude, à vérifier avant l'enregistrement.
- Compte en ligne facultatif, avec partage des cours entre deux comptes (Réglages > Cours en commun). À activer une fois avec `cours/supabase-cours.sql`.
- Les données, la connexion et le cache sont séparés de ceux des recettes. Seuls `config.js`, `vendor/` et la clé Claude du compte sont communs.

Mise à jour : changer `VERSION` dans `cours/sw.js` et `APP_VERSION` dans `cours/app.js`.
