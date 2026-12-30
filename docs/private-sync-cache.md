# Cache de synchronisation privé

Les deux caches se trouvent dans `.sync-cache/` (ignoré de Git et hors de `public/`).
En CI, seuls les deux fichiers chiffrés AES-256-GCM sont conservés dans le cache GitHub Actions.
La clé dérivée (HKDF-SHA-256) est distincte de l'usage OAuth du secret existant
`GOOGLE_OAUTH_REFRESH_TOKEN`. Ne pas publier les caches en clair ni les joindre à un artefact.
Les caches GitHub Actions ne sont pas un stockage privé : le chiffrement est donc obligatoire.
Le format authentifie aussi le nom de chaque fichier; un cache invalide bloque le workflow.

## Mise en service

Le squash merge ajoutant le marqueur `.github/private-cache-migration-v1` sur main
lance automatiquement la migration unique. Le workflow vérifie que le marqueur vient d'être ajouté.
Ne pas modifier ou supprimer ce marqueur : les mises à jour normales des données ne déclenchent pas ce workflow supplémentaire.
Si GitHub n'a pas démarré la migration automatiquement ou si elle a échoué avant sauvegarde,
lancer manuellement **Sync Drive** sur main avec `migrate_legacy_cache` une seule fois.
La migration importe le dernier instantané historique connu en local dans le runner,
puis le sync normal conserve son état et chiffre les caches.
Ne pas cocher `force_resync` pour cette migration. Ne pas lancer deux workflows en parallèle.
Les exécutions suivantes restaurent la dernière version chiffrée, et l'enregistrent
sous une nouvelle clé par exécution. Le cache GitHub n'est pas garanti permanent : si
le cache a expiré ou été supprimé, le workflow s'arrête pour éviter un resync coûteux.
Recréer explicitement via `force_resync` (peut entraîner des appels API) ou restaurer un cache local.
En cas de rotation du refresh token, les anciens caches deviennent illisibles; supprimer
les anciennes entrées de cache GitHub avant de relancer une reconstruction explicite.

En local, déplacer les anciennes copies si elles sont encore présentes :

```sh
mkdir -p .sync-cache
mv public/data/api-cache.json .sync-cache/
mv public/data/sync-cache.json .sync-cache/
```

L’ancien fichier public caché `public/data/.sync-cache.json` n’est plus utilisé et doit également rester absent.
Le build Vite refuse de démarrer si ces fichiers réapparaissent dans `public/data/`.
La suppression du dépôt courant n'efface pas les commits Git ni les anciens logs Actions.
Cette mise à jour ne modifie ni l'historique, ni les permissions Drive, ni les paramètres du dépôt.
