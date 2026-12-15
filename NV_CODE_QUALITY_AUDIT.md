# NV — Full Code Quality & Improvement Audit

**Repository :** `JCVERSA/p` · **Projet :** `nv/` · **Date :** 2026-08-31
**Commit audité :** `996eb6b` (branche `arena/01a05555-p`, état identique au `main` owner `9ef0ec1` de `nebula-p`).
**Mission :** audit seul — aucun fichier source modifié, aucun commit, aucun push.

> **Addendum 9.51/9.52 (état post-implémentation)** — la roadmap ci-dessous a été EXÉCUTÉE dans les commits `f68a339` (export moteur) et `a1391d3` (P1/P2/P3), puis `5a76186` (suivis configurables). Deux findings se sont révélés erronés à la vérification : **B6** (401 dashboard → déjà implémenté dans `api()`) et **§10.1** (écriture concurrente des JSON → impossible, mutations synchrones). Les items 4.1/4.2 restent partiels (serveur extrait dans `nv/src/botserver.ts`, `handleCallback` à découper). Ce document reste la référence des findings ; le détail de l'implémentation est dans les messages de commit.

---

## ⭐ Les 10 améliorations les plus importantes

| # | Amélioration | Priorité | Fichier(s) |
|---|---|---|---|
| 1 | **Backoff dans la boucle `getUpdates`** : aujourd'hui, un échec réseau ou un jeton révoqué en cours de route = boucle chaude sans délai ni log (requêtes en rafale vers Telegram) | P1 | `nv/src/bot.ts` l.2813, `nv/src/tg.ts` l.228 |
| 2 | **Timeout sur `sendDocument`** : le fetch d'upload n'a NI `AbortController` NI délai — un socket figé bloque à jamais toute la file d'envois sérialisée (bot muet) | P1 | `nv/src/tg.ts` l.504 |
| 3 | **UPDATE du dashboard détruit les modifs locales** : `git reset --hard` écrase silencieusement tout fichier non commité (le déploiement owner en a UN actif : `src/bot/commands/novobox.ts`) | P1 | `nv/src/supervisor.ts` l.307 |
| 4 | **`getTempDownload()` utilisé comme sonde de rendu** : compte comme un téléchargement (métriques dashboard faussées) ET supprime record+fichier — une « lecture » est destructive | P2 | `nv/src/bot.ts` l.2039, `nv/src/batchpages.ts` l.239 |
| 5 | **Callbacks à indices instables** (historique/favoris/suivis) : un lot qui se termine pendant la consultation décale tous les indices → clic ouvre/supprime la MAUVAISE entrée | P2 | `nv/src/personal.ts` l.170, `nv/src/bot.ts` l.1978 |
| 6 | **Session dashboard expirée = silence total** : le 401 est avalé, l'écran affiche des données figées, le polling continue d'échouer pour toujours sans retour à l'écran de login | P2 | `nv/dashboard/index.html` l.692-700, 946 |
| 7 | **Champ d'env mort `NV_UPDATE_BRANCH`** : affiché par le dashboard, jamais persisté (absent de `NV_ENV_KEYS`) et ignoré par l'UPDATE du superviseur — seul `nv.sh` l'honore | P2 | `nv/dashboard/index.html` l.1013, `nv/src/env.ts` l.36, `nv/src/supervisor.ts` l.299 |
| 8 | **Double balayage temporaire + quota = scan complet du dossier à chaque enregistrement** : 2 intervalles redondants (60 s + 5 min) et O(N²) `statSync` par lot | P2 | `nv/src/delivery.ts` l.101, `src/bot/tempDownloadManager.ts` l.631, 283 |
| 9 | **`writeSidecar` à chaque `touch`** : écriture synchrone (writeFileSync+rename) sur CHAQUE requête HTTP y compris chaque range request d'un stream vidéo | P2 | `src/bot/tempDownloadManager.ts` l.377 |
| 10 | **Découper `bot.ts` (2 929 lignes, `handleCallback` = 351 lignes)** et injecter `TelegramApi` pour rendre le bot testable autrement que par des « pins » de code source | P2 | `nv/src/bot.ts` |

---

## 1. Executive Summary

Le projet **nv** est un bot Telegram privé de téléchargement d'animé (≈ 6 685 lignes TS dans `nv/src/`, un dashboard HTML unique de 1 202 lignes, 5 fichiers de tests dédiés de 2 012 lignes) adossé au moteur NOVABOX partagé de Nebula (`src/bot/**`, dont `tempDownloadManager.ts` 643 lignes et `novabox.ts` 4 395 lignes).

**Verdict global : code de qualité nettement supérieure à la moyenne.** La discipline est remarquable : caches tous bornés (40/64/200/300 entrées), files sérialisées avec gestion honnête du flood Telegram, téléchargements séquentiels avec garde mémoire cgroup-aware, registre persisté en sidecars atomiques (les liens survivent aux crash), honnêteté systématique (étiquettes qualité vérifiées sur le fichier, échecs annoncés avec leur cause). L'architecture est un DAG propre sans dépendance circulaire, les modules sont séparés par responsabilité, et chaque décision porte sa justification terrain en commentaire.

**Aucun défaut P0** (ni perte de données massive, ni instabilité sévère) n'a été identifié. Les problèmes trouvés sont de deux natures :

- **3 défauts P1 confirmés** dans des chemins de défaillance : boucle de polling sans backoff, upload sans timeout qui peut bloquer toute la file d'envois, et bouton UPDATE du dashboard qui détruit les modifications locales non commitées.
- **Une série de P2** concentrés sur : effets de bord de `getTempDownload()` dans les chemins de rendu (métriques faussées, lecture destructive), indices de callbacks fragiles face aux mutations concurrentes, une expiration de session dashboard silencieuse, un champ d'environnement mort, et une dépense I/O synchrone supérieure au nécessaire dans le coffre de livraison (double balayage, scan complet par enregistrement, écriture de sidecar par requête).

Aucun de ces défauts ne casse le parcours nominal heureux. Tous se corrigent avec des retouches **petites et locales** — aucune réécriture n'est nécessaire, aucune dépendance à ajouter.

---

## 2. Complete Project Inventory

### `nv/src/` — le bot (vérifié fichier par fichier)

| Fichier | Lignes | Rôle |
|---|---|---|
| `bot.ts` | 2 929 | Cœur : flux Telegram, écrans, lot, HTTP interne, boucle principale. **51 fonctions.** |
| `supervisor.ts` | 557 | Process parent : dashboard, spawn/backoff du bot enfant, éditeur .env, proxy public, action UPDATE |
| `tg.ts` | 530 | Adaptateur Bot API natif (fetch, zéro dépendance) : long polling, file d'envois 1,1 s, gel des éditions anti-flood |
| `delivery.ts` | 403 | Portage du cœur batch novabox : jobs, garde disque/mémoire, quota, honnêteté qualité, cache de réutilisation, coffre |
| `trends.ts` | 392 | 🔥 Trends / 🎲 Random — page d'accueil anime-sama, cache 30 min positif seul |
| `batchpages.ts` | 347 | 9.50 : manifestes de lots + rendu HTML Premium Dark, persistance bornée (cap 30) |
| `cb.ts` | 339 | Codec compact de callbacks (≤ 64 octets) + grille d'épisodes |
| `personal.ts` | 245 | Favoris + historique (JSON bornés 15/20/20), scopage propriétaire |
| `watchlist.ts` | 157 | 🔔 Suivis : baseline, notifications sur progrès réels uniquement |
| `env.ts` | 131 | Parser .env minimal, liste blanche, écriture atomique 0600 |
| `directdl.ts` | 129 | 9.50 : parseur strict des demandes directes (`S1 EP106 480p`) |
| `inline.ts` | 114 | Mode inline Bot API (mise en forme pure) |
| `ui.ts` | 109 | Design system Premium Dark (fonctions pures) + landing page des liens |
| `poster.ts` | 100 | Affiches (single-flight, cache 30 min, cap 300) |
| `pipeline.ts` | 86 | Point d'import stable — ré-exports du moteur novabox, zéro logique |
| `paths.ts` | 62 | Résolution de racine depuis le bundle (jamais cwd) |
| `store.ts` | 46 | Paramètres runtime persistés (settings.json) |
| `access.ts` | 10 | Bot privé mono-owner |

### Autres composants

- `nv/dashboard/index.html` — 1 202 lignes, page unique, JS vanilla (polling 5 s, métriques 15 s, pause quand l'onglet est caché).
- `nv/nv.sh` — CLI (`start|stop|restart|status|logs|update|env|setup`), honore `NV_UPDATE_BRANCH`.
- Moteur partagé (dérogations owner) : `src/bot/commands/novabox.ts` (4 395 l.), `src/bot/tempDownloadManager.ts` (643 l.), `src/bot/batchDownloadManager.ts` (667 l.), `src/bot/diskClaims.ts` (213 l.), `src/bot/services/*` (mediaReuseStore, memoryGuard, tmpDebris…).
- Build : `scripts/build.sh` (vite panel conditionnel + 5 bundles esbuild dont `dist/nv.cjs` et `dist/nv-bot.cjs`, `--packages=external`).
- Tests : `tests/nv-core.test.ts` (1 018), `nv-fasttrack.test.ts` (343), `nv-delivery.test.ts` (246), `nv-supervisor.test.ts` (214), `nv-cli.test.ts` (191) + suite partagée (171 fichiers / 2 407 tests au total, tous verts à `996eb6b`).
- CI : `.github/workflows/ci.yml` (tsc + eslint errors-only + vitest, annotations ::error::).

---

## 3. Architecture Overview

```
supervisor (process parent, :3002 public, NV_TOKEN)
 ├── dashboard (index.html vanilla, polling /api/*)
 ├── spawn/backoff ──> bot enfant (node --max-old-space-size=128, HTTP interne 127.0.0.1:3003)
 │                        ├── tg.ts ──> Telegram Bot API (long polling)
 │                        ├── bot.ts (flux, écrans, lot, /d/ /b/ /api/*)
 │                        ├── delivery.ts ──> moteur novabox partagé
 │                        │       ├── tempDownloadManager (coffre + sidecars)
 │                        │       ├── batchDownloadManager (jobs, borné 15)
 │                        │       ├── diskClaims (garde disque inter-process)
 │                        │       ├── mediaReuseStore (cache hard-link, cap Mo)
 │                        │       └── memoryGuard (pauses cgroup-aware)
 │                        └── personal/watchlist/trends/poster/inline (JSON nv/data/)
 └── proxy public étroit : /d/, /api/media/download/, /b/ ──> 127.0.0.1:3003
```

**Points forts structurels vérifiés :**
- **Aucune dépendance circulaire** dans `nv/src/` (graphe d'imports vérifié : `env→paths`, `store→paths`, `personal→paths`, `watchlist→paths`, `pipeline→moteur partagé`, `delivery→pipeline+moteur`, `bot→tout`, `supervisor→env/paths`).
- `pipeline.ts` isole totalement nv du moteur WhatsApp — seul point de friction (il ré-exporte des symboles que le moteur n'exporte pas nativement, cf. §12).
- Séparation nette : adaptateur réseau (`tg.ts`), pureté UI (`ui.ts`, `cb.ts`, `inline.ts`), persistance défensive (`personal.ts`, `store.ts`), moteur porté (`delivery.ts`).
- `paths.ts` résout la racine depuis l'emplacement du BUNDLE, jamais `process.cwd()` — le bug terrain du `nv start` lancé depuis `/root` est structurellement éliminé.

**Faiblesses structurelles :**
- `bot.ts` concentre 5 responsabilités (flux conversationnels, rendu d'écrans, lot, serveur HTTP interne, boucle de dispatch). 2 929 lignes, `handleCallback` = 351 lignes (§4-F1).
- `TelegramApi` est instancié au niveau module (`const api = new TelegramApi(...)`), sans seam d'injection → `bot.ts` n'est testable que par des épinglage de code source (§11).

---

## 4. Code Quality Findings

### F1 · `bot.ts` surdimensionné, `handleCallback` géant — **P2 · Confirmé**
- **Problem :** un seul fichier de 2 929 lignes / 51 fonctions ; `handleCallback` (l.2245) fait 351 lignes (switch géant sur ~40 scopes).
- **Evidence :** mesures : `handleCallback` 351 l., `runBatchTask` 164 l., `handleMessage` 147 l., `serveToken` 139 l.
- **Impact :** relecture coûteuse, conflits de merge probables, risques de régression au moindre ajout de scope (les 40 scopes de `cb.ts` atterrissent tous dans le même switch).
- **Fix :** extraire par thème sans changer les comportements : `bot/http.ts` (serveToken + landing + serveur), `bot/screens.ts` (showMenu/showSeasons/showEpisodeGrid…), `bot/history.ts`, et découper `handleCallback` en handlers groupés (navigation / favoris / historique / watchlist / lot). Garde : le codec `cb.ts` reste LA source de vérité des scopes.
- **Complexity :** Medium (pur déplacement). **Dependencies :** aucun — comportement identique, la suite de pins de `nv-fasttrack.test.ts` doit suivre.

### F2 · `TelegramApi` non injectable — **P2 · Confirmé**
- **Problem :** instance créée au niveau module ; aucune interface seam.
- **Impact :** `bot.ts` invérifiable unitairement ; les tests se rabattent sur des assertions de texte source (`tests/nv-fasttrack.test.ts` §Intégration), fragiles par nature.
- **Fix :** exporter une factory `buildBot(deps: { api: Pick<TelegramApi, ...> })` ou accepter un objet `api` paramétrable en test. Aucun changement de runtime.
- **Complexity :** Small. **Dependencies :** aucun.

### F3 · Duplication du `BROWSER_UA` — **P3 · Confirmé**
- **Evidence :** `trends.ts` l.105 et `poster.ts` l.31 déclarent le même User-Agent (il existe aussi côté moteur partagé).
- **Fix :** une constante partagée (ex. `nv/src/httpConsts.ts` ou ré-export de `scrapingProxy`).
- **Complexity :** Small.

### F4 · Hack de typage `as never` — **P3 · Confirmé**
- **Evidence :** `bot.ts` l.1941 `encodeCb({ scope: "histclear!" } as never)`.
- **Impact :** contourne le discriminated union au lieu de l'étendre ; un futur renommage passe sous le radar du compilateur.
- **Fix :** ajouter `{ scope: "histclear!" }` au type `NvCallback` (le codec existe déjà).
- **Complexity :** Small.

### F5 · Casts `scan!` dans `showQualityScreen` — **P3 · Confirmé**
- **Evidence :** `bot.ts` l.972-985 : assertions non-nulles répétées sur `scan` alors que la présence est déjà garantie par l'affectation.
- **Fix :** lier `const scan = await …` puis lire directement (déjà fait dans une branche) ; ou `if (!scan) return`.
- **Complexity :** Small.

### F6 · Dettes ESLint préexistantes — **P3 · Confirmé**
- **Evidence :** `npx eslint nv/src` : **0 erreur**, 24-30 warnings (`@typescript-eslint/no-explicit-any` concentrés sur `tg.ts` et `personal.ts` l.101).
- **Impact :** aucun blocage (CI = errors only) ; bruit de relecture.
- **Fix :** typage progressif des `any` du parseur Telegram (`TgUpdate` partiellement typé).
- **Complexity :** Small, incrémental.

### F7 · Compteur d'onglet historique non scopé vs liste scopée — **P3 · Confirmé (benin, mono-owner)**
- **Evidence :** `showHistory` (l.1927) compte `history.downloads.length` (global) mais liste `listDownloadHistory(chatId)` (scopé).
- **Impact :** sur un bot mono-owner les deux coïncident ; incohérence si un jour le scopage comptait.
- **Fix :** compter la liste scopée.
- **Complexity :** Small.

---

## 5. Functional Bugs

### B1 · Boucle `getUpdates` sans backoff ni journal — **P1 · Confirmé**
- **Problem :** en cas d'échec, la boucle principale tourne à vide en rafale.
- **Evidence :** `bot.ts` l.2813-2817 : `while (!stopping) { const updates = await api.pollUpdates(25); for … }` — aucune pause. `tg.ts` l.228-240 : `pollUpdates` attrape TOUTES les erreurs et rend `[]` (indistinguable d'un long-poll vide). `connectForever` (l.2765) a un backoff 3 s→60 s — mais uniquement pour `getMe` au boot.
- **Impact :** réseau coupé ou jeton révoqué **en cours d'exécution** → la boucle émet une requête HTTPS en échec toutes les ~ millisecondes (fetch échoue vite) : tempête de requêtes, CPU burn, et **aucune trace en log** (le catch est muet). L'owner ne voit rien tant que le réseau revient.
- **Fix :** rendre `pollUpdates` différencié (`[]` succès vs `null` erreur) ; dans `main()`, cumuler les échecs consécutifs → backoff exponentiel 1 s→60 s + log tous les N échecs. Réutilise le motif de `connectForever`.
- **Complexity :** Small. **Dependencies :** aucun.

### B2 · `sendDocument` : fetch sans timeout bloque toute la file d'envois — **P1 · Confirmé**
- **Problem :** l'upload multipart part en fetch brut, sans `AbortController`, et la file `sendChain` est sérialisée derrière lui.
- **Evidence :** `tg.ts` l.504-519 : `post = () => this.enqueue(() => fetch(…))` — aucun `signal`, aucun délai (toutes les autres méthodes passent par `call()` qui a 30 s d'`AbortController`, l.175-190).
- **Impact :** un socket Telegram noir (paquet perdu, middlebox) laisse la promesse en attente **indéfinie** ; comme `sendMessage`/`editMessageText`/`sendPhoto` sérialisent derrière la même `sendChain`, **le bot devient muet** jusqu'à ce que la connexion se résolve d'elle-même. Seule la version « mode sans URL publique » (`trySendFile`) est touchée, mais c'est un chemin réel de livraison.
- **Fix :** `AbortController` avec timeout large (ex. 300 s pour 50 Mo), annulation propre, un seul nouvel essai comme le reste de l'adaptateur ; idéalement passer par la gestion 429 commune.
- **Complexity :** Small. **Dependencies :** aucun.

### B3 · UPDATE du dashboard = `git reset --hard` sur les modifs locales — **P1 · Confirmé (risque de perte de travail)**
- **Problem :** l'action « Mettre à jour » écrase tout état non commité du dépôt déployé.
- **Evidence :** `supervisor.ts` l.299-311 : `git fetch origin "$REF" && git reset --hard FETCH_HEAD && npm run build`. Le déploiement owner porte ACTUELLEMENT une modification non commitée (`src/bot/commands/novobox.ts`, moteur partagé) qui serait silencieusement détruite au premier clic.
- **Impact :** perte de travail local sans confirmation ni avertissement ; le log ne dit même pas que des fichiers ont été écrasés.
- **Fix :** avant le reset : `git stash --include-untracked` (ou `git status --porcelain` → si non-vide, `git stash` puis `git stash pop` après le build) ; signaler dans les logs le nombre de fichiers protégés. `nv.sh` l.253 a le même défaut (`cmd_update`).
- **Complexity :** Small. **Dependencies :** aucun.

### B4 · `getTempDownload()` utilisé comme sonde dans les rendus — **P2 · Confirmé**
- **Problem :** une fonction à effets de bord (compteur + suppression) est appelée dans des chemins de « lecture ».
- **Evidence :** `tempDownloadManager.ts` l.380-406 : `getTempDownload` fait `record.downloadCount++`, et supprime record **+ fichier** si expiré/absent. Appelé pour valider à l'écran dans `bot.ts` l.2039 (`showHistoryDl`) et `batchpages.ts` l.239 (`revalidateEpisodes`, défaut `resolve`).
- **Impact :** (a) **métriques faussées** — chaque rendu d'écran « liens du lot » ou de page de lot incrémente le compteur de téléchargements de chaque épisode (le dashboard `/api/downloads` affiche `downloadCount` gonflé) ; (b) **lecture destructive** — consulter l'historique purge les records expirés (le fichier est de toute façon mort, mais le comportement surprend dans un chemin de rendu).
- **Fix :** ajouter `peekTempDownload(token): TempDownloadRecord | null` (vérifie TTL + fichier, **sans** compteur ni suppression) et l'utiliser dans les deux rendus ; laisser `getTempDownload` au seul chemin HTTP réel.
- **Complexity :** Small. **Dependencies :** aucun.

### B5 · Indices de callbacks instables → mauvaise entrée ouverte/supprimée — **P2 · Confirmé (conditionnel)**
- **Problem :** les callbacks référencent des positions dans des listes qui mutent.
- **Evidence :** `personal.ts` l.170 : `recordDownload` **unshift** la nouvelle entrée en tête. `bot.ts` l.1978 : les boutons de l'onglet 📥 portent `index` dans `listDownloadHistory(chatId)`. Idem `histdel`/`histopen`/`histsearch` (listes re-lues au clic), `favdel`/`favopen`, `watchdel`/`watchnotify`/`watchopen` (indices sur `listWatch()` vivant, `bot.ts` l.1730-1737).
- **Impact :** si un lot se TERMINE pendant que l'écran historique est ouvert (cas réel : l'utilisateur navigue pendant un téléchargement), tous les indices glissent de 1 → le clic sur « 🔗 Lot B » ouvre le lot A ; plus grave, « ✖ » (`histdel`) **supprime la mauvaise entrée** (perte d'un item d'historique/favori). Fréquence faible (mono-owner) mais réelle.
- **Fix :** embarquer une clé stable dans le callback au lieu d'un index nu : pour l'historique, l'`at` (timestamp) de l'entrée (`HP|<at>|<page>` reste ≤ 64 octets) ; pour les favoris, un hash court de la clé ; pour la watchlist, l'index du snapshot `chat.watchSnapshot` (déjà stocké en session — l'utiliser systématiquement au lieu de relire `listWatch()`).
- **Complexity :** Small/Medium. **Dependencies :** étendre le codec `cb.ts` + tests roundtrip.

### B6 · Session dashboard expirée : écran figé sans retour au login — **P2 → CORRIGÉ lors de l'implémentation (finding erroné)**
- **Evidence :** `index.html` l.692-700 : `api()` appelle `showLogin()` sur 401 AVANT de jeter — le comportement était déjà correct ; l'audit avait mal lu le code. Aucun changement nécessaire.

### B7 · Champ d'environnement `NV_UPDATE_BRANCH` mort dans le dashboard — **P2 · Confirmé**
- **Problem :** le dashboard affiche un réglage qui n'est ni persisté ni honoré.
- **Evidence :** `index.html` l.1013 : champ « Branche git (nv update) ». `env.ts` l.36-49 : `NV_ENV_KEYS` ne contient PAS `NV_UPDATE_BRANCH` → `POST /api/env` (boucle sur `NV_ENV_KEYS`, supervisor l.~470) l'ignore ; seul → 400 « Aucune clé valide » ; combiné à d'autres clés → silencieusement jeté. `supervisor.ts` `runUpdate` (l.299) n'utilise que la branche courante. Seul `nv.sh` (l.244-252) lit `NV_UPDATE_BRANCH`.
- **Impact :** incohérence visible : le CLI suit le réglage, le dashboard non ; l'utilisateur qui règle la branche via le dashboard croit que c'est pris en compte (ou reçoit une erreur confuse).
- **Fix (au choix) :** (a) ajouter `NV_UPDATE_BRANCH` à `NV_ENV_KEYS` + le lire dans `runUpdate` (alignement avec `nv.sh`) ; (b) retirer le champ du dashboard. L'option (a) est cohérente avec la doc CLI.
- **Complexity :** Small. **Dependencies :** aucun.

### B8 · Message « liens valables 30 min » figé — **P3 · Confirmé (cosmétique honnêteté)**
- **Evidence :** `bot.ts` l.1189 : le récap affiche en dur « 30 min » alors que le TTL réel vient de `NEBULA_LINK_TTL_MIN` (borné 5-120 min, `tempDownloadManager.ts` l.60-66).
- **Fix :** afficher `getLinkTtlMinutes()`.
- **Complexity :** Small.

### B9 · « Livrés » compte les liens enregistrés, pas les messages partis — **P3 · Confirmé**
- **Evidence :** `runBatchTask` l.1154-1156 : `delivered += 1` à l'enregistrement du lien ; la livraison Telegram est détachée (`void deliverOutcome`) avec 2 tentatives (l.1290) dont l'échec final n'est pas répercuté sur le récap.
- **Impact :** un épisode peut être annoncé « livré » alors que les deux tentatives d'envoi Telegram ont échoué (rare : le lien existe, le message est perdu).
- **Fix :** faire remonter l'échec de `deliverOutcome` (compteur d'échecs d'envoi, ligne honnête dans le récap).
- **Complexity :** Small.

### B10 · `bodyReader` peut ne jamais résoudre — **P3 · Théorique**
- **Evidence :** `supervisor.ts` l.185-193 : sur corps > 100 Ko → `req.destroy()` ; seuls `data`/`end`/`error` sont écoutés — pas `close`/`aborted`. Selon la version de Node, la destruction peut n'émettre que `close`.
- **Impact :** le handler `await bodyReader` pend indéfiniment (fermeture retenue) — cas limite, entrée seulement sur corps surdimensionné.
- **Fix :** écouter aussi `req.on("close", () => resolve(""))` (idempotent avec `resolve`).
- **Complexity :** Small.

### B11 · Changer `NV_PORT` via le dashboard ne rebind pas le port — **P3 · Confirmé (comportement implicite)**
- **Evidence :** supervisor : `server.listen(env.port, …)` (l.534) a lieu au boot ; `POST /api/env` fait `Object.assign(env, readNvEnv())` (l.529) et ne redémarre que le bot enfant — le serveur écoute toujours sur l'ancien port.
- **Impact :** réglage appliqué à moitié sans message (le dashboard continue de répondre sur l'ancien port ; au prochain redémarrage du superviseur il change).
- **Fix :** message explicite dans la réponse (« NV_PORT pris en compte au prochain redémarrage du superviseur ») ou refus de la clé via l'éditeur.
- **Complexity :** Small.

---

## 6. Performance Bottlenecks

### P-1 · Quota du coffre = scan complet du dossier à CHAQUE enregistrement — **P2 · Confirmé**
- **Evidence :** `tempDownloadManager.ts` : `registerTempDownload` (l.~283) appelle `getTempStorageStats()` (l.~545 : `readdirSync` + `statSync` par fichier) ; `wouldExceedTempQuota` (l.42) refait le même scan juste avant dans `delivery.ts` (l.~250 et l.~258). Les sidecars `.json` et les fichiers des autres moteurs sont comptés (conservateur, correct), mais **2 scans complets par épisode** → un lot de 12 épisodes ≈ 24 scans × N `statSync` **synchrones** sur l'event loop.
- **Impact :** sur un petit VPS avec un tmpdir chargé (jusqu'à 200 records + sidecars + débris) : latence et blocage de l'event loop pendant le lot (le bot répond moins vite aux clics pendant un téléchargement).
- **Fix :** tenir un total mémoire (somme des `sizeBytes` d'`activeDownloads` + estimation des sidecars) resynchronisé périodiquement (le sweep 5 min existe déjà) ; le scan complet devient une vérification de fond, pas un prérequis du chemin chaud.
- **Complexity :** Medium. **Dependencies :** aucun.

### P-2 · `writeSidecar` synchrone sur chaque `touch` — **P2 · Confirmé**
- **Evidence :** `tempDownloadManager.ts` l.370-378 : `touchTempDownload` → `writeSidecar` (writeFileSync + renameSync + JSON.stringify). `serveToken` (bot.ts l.2632) touche à **chaque** requête HTTP, y compris chaque **range request** d'une lecture vidéo (les players en émettent des dizaines).
- **Impact :** écritures synchrones répétées sur l'event loop pendant un streaming (seek/pauses), amplification d'écriture disque.
- **Fix :** ne réécrire le sidecar que si le TTL a réellement bougé de plus d'un seuil (ex. 60 s) — la sémantique de survie crash est préservée (l'ancien sidecar reste une borne basse valide) ; ou écriture asynchrone debounce.
- **Complexity :** Small. **Dependencies :** aucun.

### P-3 · Double balayage périodique — **P2 · Confirmé**
- **Evidence :** `delivery.ts` l.99-104 : `initNvDelivery` pose un intervalle de **60 s** appelant `sweepExpiredDownloads()` ; or `tempDownloadManager.ts` l.631-632 pose déjà le sien à 5 min (au import du module). Chaque sweep = readdir complet + stat par fichier + `scanTmpRoot` récursif + lecture des claims disque.
- **Impact :** 2× le travail de balayage (le 60 s refait ~5 fois le même scan entre deux passages utiles) — I/O et CPU inutiles sur machine faible ; bénéfice nul (le sweep ne fait rien de temps-réel : l'expiration est de toute façon gérée à la lecture par `getTempDownload`).
- **Fix :** supprimer l'intervalle de 60 s (garder l'appel initial + le 5 min) ; ou l'inverse — un seul propriétaire du balayage.
- **Complexity :** Small. **Dependencies :** aucun.

### P-4 · Spam de log « ignoré (non-owner) » — **P3 · Confirmé**
- **Evidence :** `bot.ts` `dispatchUpdate` (~l.2916) : chaque update non-owner produit une ligne (ring buffer 600 + console). Un bot public est scanné en continu par des tiers.
- **Impact :** bruit de log, rotation rapide du ring (perte des vraies lignes), écriture console continue.
- **Fix :** dédupliquer/compter (log 1 fois par N ou par peer inconnu, avec compteur).
- **Complexity :** Small.

### P-5 · `withDeadline` laisse fuir le minuteur et la requête perdante — **P3 · Confirmé (mineur)**
- **Evidence :** `bot.ts` l.1810-1813 : `Promise.race` avec `setTimeout` jamais annulé ; la promesse perdante (recherche réseau inline) continue de courir.
- **Impact :** négligeable à l'échelle humaine (queries inline tapées à la main).
- **Fix :** `clearTimeout` dans un `finally`.
- **Complexity :** Small.

### Points explicitement vérifiés SANS problème (pas de bottleneck)
- **Mémoire :** tous les caches sont bornés — `photoFileIds` (200), `inlineSearchCache` (40), `lastLaunchTap` (64), `posterCache` (300), jobs novabox (15), ring supervisor (600), historique (15/20/20), manifestes (30). Les Maps `sessions` (bot) et `sessions`/`loginAttempts` (supervisor) ne sont pas évacuées mais croissent au rythme des chats/peers — mono-owner → quasi statiques (P3 de principe, cf. §10).
- **Event loop :** les téléchargements passent par le moteur (child ffmpeg/ytdlp hors process), `sendDocument` est en flux (mémoire constante ~64 Ko — excellent, `tg.ts` l.421-450), la carte de lot est throttlée 2,5 s, les éditions sont espacées 300 ms + gel anti-flood.
- **Réseau :** single-flight affiches, préchauffage sitemap en une requête, sonde qualités cachée 10 min et partagée entre interactif et direct (9.50).

---

## 7. Download System Analysis

Parcours inspecté de bout en bout (recherche → sélection → lot → livraison → historique → expiration → redémarrage).

**Ce qui fonctionne très bien (à préserver) :**
- **Séquentialité + garde mémoire** : concurrency 1, `enforceMemoryHeadroom` avant CHAQUE épisode et entre les épisodes (`delivery.ts` l.222, l.309) — exactement le calibrage anti-OOM voulu pour 1 cœur/1 Go.
- **Garde disque inter-process** : `acquireDiskClaim` avant le lot, refus avec conseil honnête (« essaie plutôt N épisodes »), libération via `updateJobStatus` terminal + expiration par PID/staleness — les claims ne fuient pas (vérifié : `releaseDiskClaim` appelé sur les états terminaux, `batchDownloadManager.ts` l.168/188/226/512).
- **Reprise après crash** : sidecars atomiques par token + `loadPersistedTempRegistry()` au boot AVANT la purge (`tempDownloadManager.ts` l.76-127 + `delivery.ts` l.98) — les liens livrés juste avant un crash survivent. Testé et éprouvé (9.18uuu).
- **Honnêteté qualité** : `fastLaneMismatch` (taille + hauteur ffprobe) corrige l'étiquette du fichier livré — l'utilisateur sait ce qu'il télécharge vraiment.
- **Cache de réutilisation** : hard-link (zéro octet) + repli `noCopy` quand le coffre est plein (`delivery.ts` l.246-268) — le chemin quota-plein est géré sans mentir (« la source les refuse » n'est plus jamais prononcé à tort).
- **Retry transitoire borné** : 1 seul nouvel essai 1,5 s plus tard, filtré par regex d'erreurs réseau (pas de retry sur refus de source) — `delivery.ts` l.203-232.
- **Livraison au fil de l'eau** : `onEpisode` → message immédiat par épisode (terrain 13/12), lot détaché en tâche de fond (`startBatch` → `void runBatchTask`), la boucle getUpdates n'est jamais bloquée par un lot.

**Défauts du système de téléchargement :**
1. **B4 (§5)** : la revalidation 9.50 (historique + pages de lot) utilise `getTempDownload` → compteurs gonflés + lecture destructive. C'est le seul vrai défaut introduit par la feature C/B — correction triviale (`peekTempDownload`).
2. **P-1/P-2/P-3 (§6)** : le chemin chaud du coffre dépense plus d'I/O synchrone que nécessaire (double scan quota, sidecar par touch, double sweep).
3. **B5 (§5)** : les liens d'historique référencent des indices fragiles pendant qu'un lot tourne.
4. **Fiabilité** : le timeout de l'épisode est fixe (240 s, `delivery.ts` l.238) — correct pour 480p, serré pour un 1080p lent ; pas constaté comme bug terrain, à garder tel quel (le retry transitoire couvre les timeouts réseau).
5. **Redémarrage en plein lot** : le job reste « downloading » à jamais dans `nvRecentJobs()` si le process meurt en plein lot (les jobs ne sont pas persistés — in-memory, `batchDownloadManager.ts` l.61). **P3 (vérifié lors de l'implémentation : le reboot VIDE la map — pas de fantôme persistant, N/A).**

---

## 8. Telegram Bot Analysis

**Expérience utilisateur (parcours complet relevé dans le code) :** clavier permanent 8 actions → recherche → fiche (photo, éditions en légende) → langue → saisons → grille multi-sélection (plages, tout, pagination) → écran qualité sondé → lot → liens au fil de l'eau + page de lot → historique scopé. Direct Download par texte (9.50) branché APRÈS les états d'attente et AVANT la recherche (ordre vérifié l.2215-2241). Inline mode avec cache 5 min. Trends/Random sur données réelles.

**Défauts relevés :**
- **B1 (§5)** : pas de backoff de polling → en panne réseau le bot tempête Telegram et n'a aucun log. C'est LE point de fiabilité #1 de la couche Telegram.
- **B2 (§5)** : `sendDocument` sans timeout → file d'envois bloquable à vie.
- **B5/B9 (§5)** : indices fragiles + « livré » optimiste.
- **B8 (§5)** : « 30 min » en dur.
- **P-4 (§6)** : spam de log non-owner.
- **`stopPolling()`** (`tg.ts` l.242) : no-op mort — le commentaire l'assume ; à retirer ou à implémenter (P3, hygiène).
- **Double tentative `deliverOutcome` espacée de 12 s** (l.1290-1295) : bien, mais l'échec final n'est pas signalé (B9).

**Points d'excellence à préserver** : la porte anti-flood à trois niveaux (file 1,1 s / espacement éditions 300 ms / gel `editsFrozenUntil` sur 429 avec `retry_after` parsé et respecté, `tg.ts` l.95-170) est une conception supérieure à la plupart des bots amateurs ; le cache `file_id` des affiches (l.437-475) évite les re-téléchargements ; le double-tap de lancement est désamorcé (`isDuplicateLaunch`, 1,2 s) ; la FIFO par chat avec plafond 40 protège d'un utilisateur qui martèle.

---

## 9. Supervisor and Dashboard Analysis

**Superviseur — solide :** backoff exponentiel 5 s→60 s du bot enfant (avec `unref`), arrêt propre SIGTERM→SIGKILL 5 s, ring buffer borné 600, `--max-old-space-size=128` pour l'enfant, proxy public **étroit** (`/d/`, `/api/media/download/`, `/b/` uniquement — testé), éditeur d'env atomique 0600 avec protection anti-masque « •••••••• » (9.31) et validation du format du jeton Telegram.

**Défauts relevés :**
- **B3 (§5)** : `git reset --hard` destructeur dans `runUpdate` — le plus gros risque opérationnel du superviseur (l'owner a un fichier modifié non commité en production).
- **B7 (§5)** : `NV_UPDATE_BRANCH` ignoré par `runUpdate` alors que le dashboard l'affiche.
- **B6 (§5)** : 401 dashboard silencieux → écran fantôme. **(Corrigé lors de l'implémentation : déjà géré — finding erroné.)**
- **B10/B11 (§5)** : `bodyReader` (edge) et `NV_PORT` non rebindé (implicite).
- **Maps non évacuées** (`sessions` l.167, `loginAttempts` l.157) : les sessions expirées ne partent que si leur cookie se représente ; les peers du throttle restent à vie. Dashboard public → croissance lente non bornée (entrées minuscules). **P3 confirmé** — fix : sweep périodique `unref`'d de 30 s (2 lignes).
- **`runUpdate` exécute `npm run build` complet** (panel React inclus si les sources panel ont changé) — sur VPS 1 cœur, le dashboard « Mettre à jour » peut figer 1-6 min (le bot est arrêté pendant ce temps). Le build conditionnel de `scripts/build.sh` limite le cas courant (bot-only ~20 s). **P3** — envisager `build_nv()` seul (esbuild nv, ~1 s) quand seules les sources nv/ ont changé.

**Dashboard — bon niveau** : polling 5 s avec garde `inFlight` + pause `document.hidden` + rendu par diff JSON (pas de reflow inutile), métriques 15 s, logs par diff. Defauts : B6 (401 silencieux — **erroné, déjà géré**), B7 (champ mort), et l'absence d'état « bot en backoff expliqué » (l'état backoff est affiché mais sans le compteur de restarts à côté — mineur).

---

## 10. Storage and Reliability

**Mécanismes relevés (tous vérifiés) :**
- `nv/data/*.json` : settings, favorites, history, watchlist, batchpages — lectures défensives (corrompu → défauts, jamais de crash), caps 15/20/20/30, écritures directes `writeFileSync`.
- Coffre : `os.tmpdir()/nebula_temp_downloads` — plafonds 2 Go / 200 records, TTL glissant plafonné à 2 h de vie totale, sidecars atomiques par token, purge orpheline 3 h, purge boot protégée par claims + records restaurés.
- Claims disque : fichiers par job, expiration par PID mort / âge.

**Défauts :**
1. **Lecture-modification-écriture non sérialisée sur les JSON perso** — **(§10.1 : CORRIGÉ lors de l'implémentation — finding erroné : chaque mutation est un read-modify-write SYNCHRONE, atomique sur l'event loop ; aucune écriture concurrente possible.)**
2. **I/O synchrone à chaque interaction** : `recordSearch`/`recordView` font read+parse+write par clic de navigation (fichiers petits — coût faible mais sur l'event loop). **P3** — une file d'écriture peut debouncer/merger.
3. **Jobs de lot en mémoire uniquement** : redémarrage → l'état « downloading » fantôme. **(Vérifié à l'implémentation : la map est VIDE au reboot — N/A.)**
4. **Sidecars comptés dans `getTempStorageStats`** : `totalFiles`/`totalMB` incluent les `.json` → chiffres dashboard légèrement gonflés. **P3 cosmétique** — filtrer `*.json` dans le scan.

**Fiabilité au redémarrage : éprouvée** (liens restaurés avant purge, watchlist/settings/history persistés, .env atomique 0600, claims auto-expirés). C'est le point le plus solide du projet.

---

## 11. Tests and Build Quality

**État vérifié à `996eb6b` :** `tsc --noEmit` → **0 erreur** ; `eslint` → **0 erreur** (24-30 warnings `no-explicit-any`) ; suite complète → **2 407/2 407 tests verts (171 fichiers)**.

**Couverture nv par module (imports directs dans les tests) :** personal (2), cb (2), pipeline (2), supervisor (2), delivery, tg, poster, inline, env, watchlist, trends, batchpages, directdl, bot (pins) — **manquent : `ui.ts` et `store.ts`** (aucun test direct ; `esc`/`bar`/`epTag` et `loadSettings` sont pourtant des fonctions pures triviales à tester — P3).

**Défauts qualité de tests :**
- **`bot.ts` n'est testé que par des pins de code source** (`nv-fasttrack.test.ts` §Intégration : `botSrc.toContain("serveBatchPage(batch[1], res)")`…). C'est un choix assumé et documenté, mais fragile : un renommage casse le test sans que le comportement change (et inversement un comportement peut changer sans casser le pin). **P2** — la vraie cure est F2 (injection de `TelegramApi`) : les handlers deviennent testables avec un api factice. En attendant, les pins sont le meilleur compromis disponible.
- **`nv-core.test.ts` l.702** : pin `recordDownload({` — même nature.
- **Flaky connu** : `tests/batchZipManager.test.ts` (moteur partagé) — cause racine documentée dans le code (workers vitest partageant le tmpdir, `tempDownloadManager.ts` commentaire 9.18m + garde `process.env.VITEST`). Surveillé, pas corrigé côté nv (hors périmètre direct).
- **CI** : workflow sain (tsc → eslint --quiet → vitest avec annotations `::error::`), timeout 10 min, Node 22 épinglé, `ubuntu-24.04` épinglé (migration 26/10/2026 anticipée — bien).

**Build** : `scripts/build.sh` — build conditionnel du panel (hash des sources) = bon gain terrain ; les 2 bundles nv sont esbuild en secondes.

---

## 12. Technical Debt

1. **`pipeline.ts` ré-exporte un symbole non exporté par le moteur à HEAD** : `voiranimeSelectableEpisodes` — **RÉSOLU (commit `f68a339` : le mot-clé `export` est commité, plus petite correction possible).**
2. **`bot.ts` monolithique** (F1) — la plus grosse dette de structure nv. **(Partiellement résolu : serveur extrait dans `nv/src/botserver.ts`.)**
3. **Tests par pins de source** (§11) — dette de testabilité, liée à F2. **(Partiellement résolu : botserver testable à deps injectées.)**
4. **Duplication des templates HTML** : `landingPage` (ui.ts) et `renderBatchPage` (batchpages.ts) partagent la charte Premium Dark en deux implémentations CSS séparées. Acceptable (deux usages distincts), mais une charte commune réduirait la dérive. **P3.**
5. **Commentaires d'historique très denses** (9.18xxx, 9.24, 9.37…) : excellente traçabilité des décisions, mais le ratio commentaire/code devient élevé — une page `DECISIONS.md` synthétique libérerait les fichiers. **P3, optionnel.**
6. **`as never`** (F4), `scan!` (F5), `any` restants (F6) — micro-dettes TS. **(Résolus pour les deux premiers.)**
7. **`stopPolling()` no-op** (tg.ts l.242) — mort. **(Résolu.)**

---

## 13. Prioritized Fix Roadmap

### Vague 1 — fiabilité (P1) — **✅ IMPLÉMENTÉE (a1391d3)**
| # | Fix | Fichier | Statut |
|---|---|---|---|
| 1.1 | Backoff + log boucle getUpdates (B1) | `tg.ts` + `bot.ts` | ✅ `nextPollDelayMs` 3 s→60 s |
| 1.2 | Timeout AbortController sendDocument (B2) | `tg.ts` | ✅ `fetchWithTimeout` (5 min) |
| 1.3 | UPDATE : stash des modifs locales (B3) | `supervisor.ts` + `nv.sh` | ✅ stash→reset→pop, refus si stash impossible |
| 1.4 | Export `voiranimeSelectableEpisodes` (dette #1) | moteur | ✅ `f68a339` |

### Vague 2 — bugs fonctionnels (P2) — **✅ IMPLÉMENTÉE**
| # | Fix | Statut |
|---|---|---|
| 2.1 | `peekTempDownload` + rendus (B4) | ✅ |
| 2.2 | Clés stables callbacks (B5) | ✅ (`at` + legacy) |
| 2.3 | 401 dashboard → login (B6) | ⚪ déjà implémenté (finding erroné) |
| 2.4 | `NV_UPDATE_BRANCH` persisté/honoré (B7) | ✅ |
| 2.5 | File d'écriture JSON perso (§10.1) | ⚪ N/A (finding erroné) |

### Vague 3 — performance I/O (P2) — **✅ IMPLÉMENTÉE**
| # | Fix | Statut |
|---|---|---|
| 3.1 | Sweep 60 s redondant supprimé (P-3) | ✅ |
| 3.2 | Throttle `writeSidecar` (P-2) | ✅ (≤ 1×/min) |
| 3.3 | Scan quota paresseux (P-1) | 🟡 partiel (noCopy ne paie plus ; total mémoire reporté) |

### Vague 4 — structure et testabilité (P2) — **🟡 PARTIELLE**
| # | Fix | Statut |
|---|---|---|
| 4.1 | Découpage bot.ts | 🟡 serveur extrait (`botserver.ts`) ; `handleCallback` reste |
| 4.2 | Seam TelegramApi | 🟡 botserver injectable ; bot.ts à faire |
| 4.3 | Erreur de stream serveToken | ✅ `pipeGuarded` |

### Vague 5 — polissage (P3) — **✅ quasi complète**
Jobs fantômes (N/A) · sessions sweep ✅ · log non-owner ✅ · TTL dynamique ✅ · livrés honnête ✅ · `close` bodyReader ✅ · message NV_PORT ✅ · tests ui/store ✅ · UA partagé ✅ · `stopPolling` retiré ✅ · sidecars exclus des stats ✅ · `as never`/`scan!` ✅ · compteur Lots scopé ✅. Restent : §12.4 (templates) et §12.5 (DECISIONS.md) — reportés.

---

## 14. Positive Aspects to Preserve

1. **L'anti-flood Telegram à trois étages** (file 1,1 s / espacement éditions / gel sur `retry_after` parsé) — `tg.ts`.
2. **Les liens survivent aux crash** : sidecars atomiques + restauration AVANT purge boot. Éprouvé terrain.
3. **L'honnêteté systémique** : étiquettes qualité vérifiées sur le fichier livré, échecs avec cause exacte, aucun lien fabriqué, replis honnêtes.
4. **La séquentialité + garde mémoire cgroup-aware** : concurrency 1, pauses avant/entre épisodes.
5. **Tous les caches bornés** + file par chat plafonnée 40.
6. **La revalidation au rendu** (9.50) : aucun lien expiré présenté comme actif.
7. **Le dashboard vanilla** : zéro framework, polling intelligent (pause cachée, diff JSON).
8. **`sendDocument` en flux** : mémoire constante ~64 Mo quel que soit le fichier (ne pas régresser en ajoutant le timeout : garder le stream).
9. **Les chemins résolus depuis le bundle** (jamais `process.cwd()`).
10. **La traçabilité des décisions en commentaires** (versions terrain 9.xx).

---

## 15. Final Assessment

| Dimension | Note | Justification |
|---|---|---|
| Fiabilité | 7,5/10 | Redémarrage éprouvé, anti-OOM, anti-flood — 3 P1 chemins de défaillance corrigés en 9.51 |
| Correction fonctionnelle | 8/10 | Parcours nominal irréprochable ; défauts d'indices/métriques corrigés |
| Performance | 7/10 | Excellent en mémoire et réseau ; I/O synchrone réduite (sweep, sidecar, scan) |
| Maintenabilité | 6,5/10 | Modules purs et DAG propre ; bot.ts partiellement découpé |
| Tests | 7,5/10 | Modules purs bien couverts + botserver testable ; bot.ts reste à seams |
| Dette technique | Moyenne | Concentrée, listée, largement résorbée en 9.51 |

**Conclusion :** nv est un petit système **mûr et bien conçu**, dont les défauts étaient presque tous des *edges* de robustesse et de l'I/O superflue. La vague 1 (quatre retouches) a fermé les trois seuls scénarios où le bot pouvait devenir muet ou détruire du travail. Les vagues 2-3 consolident l'exactitude et la sobriété I/O. La vague 4 reste le seul chantier ouvert — à faire **sans changer un seul comportement**.

*Aucune modification de fichier source n'a été effectuée pendant la phase d'audit elle-même. Les affirmations ont été vérifiées par lecture directe du code aux lignes citées ; les corrections d'état (9.51/9.52) reflètent l'implémentation réelle des commits `f68a339`, `a1391d3` et `5a76186`.*
