# Règles de session Arena — repo JCVERSA/p

Instructions permanentes de l'owner (enregistrées le 05/12/2026, valables pour
toutes les sessions Arena sur ce repo) :

## Pull requests et branches

1. **Ne jamais ouvrir de pull request.**
2. **Ne jamais fermer une pull request existante.** (La PR #1 « Nebula 2.9.x »
   reste ouverte telle quelle — on n'y touche pas, on ne la ferme pas.)
3. **Ne jamais merger la branche de travail.** `arena/01a05555-p` EST la
   branche principale de fait : tout le travail se committe et se pousse
   dessus, directement. Pas de merge, pas de rebase vers une autre branche,
   pas de squash.

La branche `arena/01a05555-p` porte à la fois le bot Nebula (racine du repo)
et l'app Android NoVaY (`novay/`) — c'est la seule branche vivante.

## Sync vers le repo de production (nebula-p)

4. **Après chaque mise à jour livrée sur `arena/01a05555-p`**, synchroniser
   `JCVERSA/nebula-p` (branche `main`) — c'est LE repo de déploiement
   (`manage.sh` / commande `nebula` y fait son `git pull`). Le sync se fait
   **depuis le PC de l'owner** (le token Arena n'a PAS les droits d'écriture
   sur nebula-p — 403 vérifié le 07/12/2026).

   **Décision owner 07/12/2026 — sync COMPLET (option A)** : on pousse
   l'arbre EN ENTIER, `novay/`, `ARENA_RULES.md` et workflows dev inclus
   (pas de filtrage). Commande canonical (PowerShell) :

   ```
   cd C:\Users\user\Desktop\nebula-p; git fetch https://github.com/JCVERSA/p.git arena/01a05555-p; git read-tree -u --reset FETCH_HEAD; git status; git commit -m "sync <version> (<résumé court>)"; git push origin main
   ```

   Message de commit : `sync <version> (<résumé>)` — ex. `sync 9.20
   (episodes anime-sama page saison + client voiranime.homes DLE + defaut as)`.

   Puis, sur le VPS (dans le déploiement du bot) : `./manage.sh update`
   (ou `nebula update`) — pull + build + redémarrage, verrou anti-batch.

   Dernier sync prod : `9.19n` (2026-11-09). En attente : 9.20 anime
   (client voiranime.homes DLE, episodes sama epsJeton, défaut as).
