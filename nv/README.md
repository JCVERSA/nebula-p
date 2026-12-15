# nv — bot Telegram privé de téléchargement d'anime

Projet **séparé** (dossier dédié dans ce repo) : un bot Telegram qui ne fait
QU'UNE chose — télécharger des animes — avec une interface **100 % boutons**
(listes, grille d'épisodes, pagination, progression éditée en place).

Il réutilise la **pipeline NOVABOX éprouvée de Nebula** (recherche anime-sama,
sonde de langue VF, wiring, téléchargement HLS « Cat-Catch » parallèle,
repli miroirs) en important uniquement les **services feuilles** — jamais le
moteur WhatsApp. **Zéro dépendance supplémentaire** : axios/cheerio/ffmpeg
sont déjà ceux du déploiement → aucun `npm install` sur le conteneur.

## Structure

```
nv/
├── src/
│   ├── supervisor.ts   # process parent : dashboard (port NV_PORT) + bot enfant
│   ├── bot.ts          # bot enfant : Telegram (polling, boutons) + HTTP interne (liens)
│   ├── tg.ts           # adaptateur Bot API natif (fetch, zéro framework)
│   ├── pipeline.ts     # colle au-dessus des services NOVABOX (portages exacts)
│   ├── cb.ts           # codec callback_data + grille d'épisodes (≤ 64 octets)
│   ├── links.ts        # liens temporaires TTL glissant 30 min (+ purge)
│   ├── queue.ts        # file STRICTEMENT sérialisée (1 téléchargement à la fois)
│   ├── env.ts / paths.ts / access.ts
├── dashboard/          # dashboard multi-pages (17 pages HTML + assets partagés)
│   ├── login.html     # connexion owner (jeton) / sous-admin (user+mdp+tg)
│   └── dashboard.html … profile.html # pages indépendantes, coque commune
└── nv.sh               # CLI : start/stop/restart/status/logs/update
```

## Installation (1 ligne — même parcours que WhatsApp)

Sur le serveur (root conseillé) :

```bash
curl -fsSL "https://raw.githubusercontent.com/JCVERSA/nebula-p/main/scripts/install-nv.sh" | sh
```

L'installateur : vérifie archi/espace/Node ≥ 22 (installe sinon) et ffmpeg
(**obligatoire**, échec franc s'il manque), clone/actualise le dépôt, installe
la commande **`nv`** dans le PATH (`/usr/local/bin`, `~/.local/bin` si
non-root), installe les dépendances **plafonnées** si `node_modules` est absent
(zéro installation si Nebula est déjà là — dépendances partagées), crée
`nv/.env` (0600) et propose l'assistant de configuration, puis le démarrage.

Pour les questions interactives (env + démarrage), préférer :

```bash
sh -c "$(curl -fsSL https://raw.githubusercontent.com/JCVERSA/nebula-p/main/scripts/install-nv.sh)"
```

Options : `--dir /chemin` (dossier d'install, défaut `~/p`), `--skip-build`.

## Manager — commande `nv` (parité manage.sh)

```
nv start          démarre superviseur + bot
nv stop           arrêt propre (SIGTERM → SIGKILL)
nv restart
nv status         état : superviseur, bot, Telegram, liens
nv logs [filtre]  log du superviseur (filtre optionnel)
nv update         git fetch + reset + build + relance (bot arrêté pendant)
nv setup          node + ffmpeg + deps + build
nv env            assistant INTERACTIF : menu numéroté, validation, secrets masqués
nv env list       clés + valeurs (secrets masqués ••••)
nv env set CLE VALEUR    écrit dans nv/.env (0600) après validation
nv env get CLE           relit une valeur
nv env unset CLE
nv env edit              ouvre l'éditeur
```

`update` suit la branche courante du dépôt (surcharge : `nv env set
NV_UPDATE_BRANCH <branche>`, sinon `main`). `NV_HOME` déplace `.env`/`data`
(pour tester : `NV_HOME=/tmp/nv-test nv env list`).

## Configuration — `nv/.env` (0600, jamais commité)

```
NV_TELEGRAM_TOKEN=123456:ABC...   # @BotFather → /newbot
NV_OWNER_ID=123456789             # ton id : @userinfobot (bot PRIVÉ — seul toi es servi)
NV_TOKEN=<jeton dashboard>        # login du dashboard (invente un secret)
NV_PUBLIC_URL=https://<host>      # base publique des liens (vide = envoi direct < 50 Mo seul)
NV_PORT=3002                      # port public du dashboard
NV_MEDIA_PORT=3003                # port interne bot (127.0.0.1)
NV_DEFAULT_LANG=VF               # langue par défaut (VF ou VOSTFR — défaut VF)
NV_UPDATE_BRANCH=main             # branche suivie par nv update (défaut : courante)
```

## Déploiement manuel (conteneur où tourne déjà Nebula)

```bash
cd /root/p
git fetch origin main && git reset --hard FETCH_HEAD
npm run build                      # esbuild : dist/nv.cjs + dist/nv-bot.cjs (secondes)
nv/nv.sh start                     # superviseur + bot
nv/nv.sh status
```

Dashboard : `http://<host>:3002` → jeton `NV_TOKEN`.
Onglet **Système** : env, start/stop/restart, **update** (git + build, ~30 s,
bot arrêté pendant l'opération), logs, métriques.
Onglet **Téléchargements** : file en direct + liens actifs.

## Utilisation (Telegram)

Écris simplement le nom d'un anime — pas de commande obligatoire. Le flux
(modèle Gozilla/FileToLink) :

```
nom de l'anime → résultats (avec infos) → saisons → grille d'épisodes
→ sélection (tap = ✅) → qualité → message batch (progression par épisode)
```

- **VF par défaut** (`NV_DEFAULT_LANG`, bascule 🇯🇵 aux écrans saisons) ;
- **batch** : sélection multiple au tap, **📦 Tout**, **🔢 Plage** (« 1-12 »
  ou « 1,3,5-8 ») — un seul message suit tout le lot, épisode par épisode ;
- **commandes** visibles au « / » (menu ☰) : `/start` (menu), `/aide`,
  `/etat` (file + liens + disque), `/purge`, `/annuler`, `/ping` ;
- **liens** : bouton ⬇️ = **vrai téléchargement** (Content-Disposition
  attachment — pas un player), bouton ▶️ = lecture en ligne, TTL 30 min ;
  fichiers < 50 Mo envoyés directement dans le chat.

### 9.33 — Trends/Random sur la homepage anime-sama (+ 9.33b : domaine résolu)

- **Source réelle** : page d'accueil « Saison N en cours » = animés en
  diffusion, ordre de la page (aucun classement inventé) ; affiches,
  statuts et langues VF/VOSTFR lus sur la page ;
- **9.33b (terrain 17:22)** : `fetchTrending` suit le MÊME chemin réseau
  que la recherche — résolution du domaine COURANT via le lanceur
  (`ensureSamaOrigin`) AVANT le fetch (le repli `.to` renvoie 404 après
  un déménagement), 2ᵉ tentative avec re-résolution forcée ;
- indisponible → **cause exacte** affichée (HTTP, réseau, forme de la
  page : octets/liens/images) et dans `nv logs` ;
- **9.33c (terrain 17:50)** : le lanceur anime-sama.pw a été **refondu**
  (tableau « Statut des domaines ») — l'extraction `btn-primary` du service
  partagé ne trouve plus le bouton et rend le repli `.to`, qui sert une
  **coquille 200 vide** (0 lien catalogue). Trends résout donc AUSSI
  lui-même : lecture directe du lanceur (bouton → redirections suivies
  jusqu'au domaine final, p. ex. `.si` → `.tv`), suivi d'une coquille
  (meta refresh / JS / lien officiel) en une relance ;
  domaines **officiels** uniquement (tv/si/fr/to/org/eu — liste du
  lanceur) : les sites frauduleux qui usurpent l'identité
  (anime-sama.com, .net, animesama.*, …) sont rejetés.

### 9.34 — anime-sama.tv pour TOUT (owner 13/12)

- Domaine **principal = `anime-sama.tv`** (confirmé owner + tableau du
  lanceur) → c'est le **repli** du résolveur partagé (recherche, fiches,
  saisons, épisodes, referers, allowlist) — l'ancien `.to` sert une
  coquille 200 vide ;
- lanceur **refondu** : bouton « Accéder à Anime-Sama » (sans
  `.btn-primary`) → extraction = bouton **ou** premier lien vers un
  domaine **officiel** (tv/si/fr/to/org/eu) ; les sites **frauduleux**
  listés par le lanceur (anime-sama.com, .net, animesama.*, …) sont
  rejetés ;
- allowlist statique urlSafety : `.tv` + `.si` ajoutés ;
- Trends garde son auto-résolution (9.33c) en ceinture de sécurité.

### 9.35 — .tv en premier, partout (terrain : sonde .si ECONNABORTED)

- Terrain 13/12 (logs owner) : `trends indisponibles : ECONNABORTED ·
  anime-sama.si` — la sonde du domaine de REDIRECTION (.si) expirait
  depuis le VPS et faisait perdre ~8 s AVANT même d'essayer .tv ;
- **Trends** : le principal `.tv` est fetché **en premier et
  directement** ; la résolution dynamique (lanceur) ne devient qu'un
  SECOURS ;
- **Résolveur partagé** : sonde du bouton en échec → on sert le
  PRINCIPAL déclaré (`.tv`) au lieu d'un domaine de redirection
  invérifiable, SANS cache 24 h (retry au prochain appel) — la
  recherche et les épisodes en profitent aussi ;
- explication des « 0 résultat » de recherche d'avant-9.34 : elles
  tapaient le `.to` coquille (fetch.php mort) → 0 résultat pour tout.

### 9.36 — Recherche réparée : la page /catalogue/ réelle (fetch.php mort)

- Terrain 13/12 (owner) : « sa dit que sa existe pas alors que sur
  anime-sama.tv je les vois » — l'endpoint historique de recherche
  (`template-php/defaut/fetch.php`) est **mort** sur le domaine principal
  (HTTP 500 vérifié) → 0 résultat pour TOUT ;
- la recherche lit désormais la **page `/catalogue/`** du site (toutes les
  fiches : titre, type Anime/Film/Scans/Webtoon, langues par drapeaux,
  vignettes) et filtre **localement** : tous les mots requis, accents et
  ponctuation neutralisés, pertinence préfixe > mot > inclusion, cap 20 ;
- catalogue en mémoire (TTL 6 h, single-flight) : la 1re recherche paie la
  lecture, les suivantes sont instantanées ;
- échec honnête préservé (contrat 8.69) : source muette ou structure
  changée → « indisponible », jamais un « aucun résultat » déguisé ;
  publicité et sites frauduleux rejetés (hôtes officiels uniquement).

### 9.37 — Performance & stabilité (fast track)

**P1 — réactivité** : `await processUpdate` gelait getUpdates pendant tout
un lot (minutes) → dispatch contrôlé : requêtes inline en tâche de fond,
messages/callbacks en **file FIFO par chat** (ordre strict conservé,
plafond 40), lot en **tâche de fond** avec garde `batchInFlight`
(double-lancement bloqué, double-tap ignoré), erreurs capturées (carte
honnête, jamais de crash). Carte de lot : progression éditée au plus
toutes les 2,5 s (débit laissé aux liens et réponses).

**P2 — inline** : réponse **immédiate** (fini l'attente ≤ 2,2 s
d'affiches avant réponse) ; vignettes du catalogue/trends incluses sans
AUCUNE requête ; affiches manquantes préchargées en fond (cache 30 min) ;
timeout de recherche jamais caché comme « aucun résultat » ; poster.ts :
single-flight (dédup des requêtes concurrentes), échec réseau non caché,
plafond 300 entrées ; `sendPhoto` : **file_id** Telegram réutilisé (repli
URL conservé).

**P3 — téléchargements** : échec **transitoire** (timeout/ECONN/…) → un
seul nouvel essai 1,5 s plus tard (refus de la source : jamais retentis) ;
épisodes TOUJOURS séquentiels (garde mémoire inchangée).

**P4 — mémoire** : `sendDocument` en **flux** (multipart en ReadableStream,
Content-Length exact — ~64 Ko constants au lieu de 2× le fichier), file
d'envoi et Retry-After 429 conservés.

### 9.38 — recherche sur le PRINCIPAL d'abord + fin des cascades de flood

- Terrain (owner) : « recherche à la main → *catalogue illisible* » alors
  que Trends/Random marchent — le cache de résolution portait un domaine
  **coquille** (200, 9659 o, zéro lien catalogue) servi 24 h ;
- **la sonde du résolveur valide maintenant le CONTENU** : un domaine final
  sans AUCUN lien `/catalogue/` n'est jamais mis en cache (le principal est
  servi et la résolution sera retentée) ;
- **la recherche demande `.tv` DIRECTEMENT en premier** (comme Trends) —
  la résolution dynamique n'est plus qu'un secours ;
- **éditions sous budget** (terrain : ~70 « Telegram flood
  (editMessageText) » d'affilée) : gel des éditions pendant le
  `retry_after` annoncé + espacement minimal 300 ms ; une édition gelée ne
  déclenche JAMAIS un sendMessage de secours — le débit reste aux liens et
  aux réponses.

### 9.39 — catalogue COMPLET via sitemap + gel immédiat des éditions floodées

- Terrain (owner) : « catalogue : 46 fiches indexées » puis 0 résultat pour
  « tokyo revengers » / « Naruto » / « soul eater » — la page /catalogue/
  est **paginée** (≈ 46 fiches/page, A→Z) : les lettres N/S/T n'étaient
  tout simplement pas indexées ;
- **source complète = le `sitemap.xml` du site** : TOUT le catalogue en
  UNE requête (racines de fiches uniquement — saisons/langues/fraude
  exclus, slugs à points inclus), cache 6 h, repli page catalogue si le
  sitemap échoue ;
- **préchauffage au boot** du bot nv : l'index complet est prêt avant la
  première recherche ;
- éditions floodées : **gel immédiat** dans l'adaptateur (le 429 d'une
  édition ne paie PLUS un retry de 10-11 s — terrain : ~80 cascades
  « flood (editMessageText) ») ; les liens et réponses gardent le débit.

### 9.47 — l'écran gelé devient un NOUVEAU message (le vrai bug d'affichage)

Terrain 14/12 (owner : « rien n'a changé ») — si, et le nouveau log le
prouvait : `épisodes DLE : 11 (langue VF)` (les épisodes SE chargeaient)
suivi de `édition ignorée (gel/espacement anti-flood)`. Cause finale :
la porte anti-flood 9.38/9.39 répondait « succès » (true) aux éditions
qu'elle jetait → `editScreen` croyait l'écran mis à jour et ne
retombait JAMAIS sur un nouveau message → **grille d'épisodes invisible,
écran collé sur « chargement… »** alors que tout était prêt.
- correctif : `editMessageText`/`editMessageCaption` prennent un
  drapeau `essential` — **les écrans de NAVIGATION** (saisons, grille,
  qualité — via `editScreen`) **rendent false** quand la porte les
  gèle → repli **sendMessage** : l'utilisateur VOIT l'écran (après la
  file d'envoi, ≤ quelques secondes) ;
- les cartes de **progression** restent droppées (true, débit
  préservé) — le contrat anti-cascade 9.38 est intact ;
- test fonctionnel : 429 simulé → gel ; écran essentiel → false SANS
  requête ; progression → true.

### 9.46 — fin des écrans collés sans trace (429 DLE + silence)

Terrain 13/12 23:42 (owner) : écran « chargement des épisodes… » collé
en boucle, **aucune ligne de log** après le câblage des saisons. Trois
causes combinées, toutes corrigées :
- **l'API DLE (voiranime) nous limitait en 429** (3× « recherche
  voiranime indisponible : 429 » en amont — le mode inline tape une
  recherche par frappe, chacune + sondes de langue) : **pacing 350 ms**
  entre requêtes DLE + **coupe-circuit 60 s** après un 429 (échec
  honnête immédiat, le site n'est plus martelé) ;
- `fetchEpisodesMap` avalait TOUTES les erreurs en silence (429 y
  compris) → cause désormais **loggée ET gardée** ;
- l'écran disait « aucun épisode disponible » pour un simple refus
  temporaire → il affiche maintenant la **cause exacte** (« limite de
  débit — réessaie dans Xs »).
Traçabilité : une édition ignorée par la porte anti-flood (écran
rafraîchi au prochain affichage) est désormais **visible dans les
logs** (throttle 5 s) — un écran gelé ne peut plus être indétectable.
Et la branche DLE logge ses succès comme les autres (`épisodes DLE :
N`).

### 9.45 — parcours va (voiranime) COMPLET dans l'UI Telegram

Portage du moteur DLE va dans nv (avant : la recherche 9.42 trouvait,
mais la sélection mourait — session figée « as » → parseur anime-sama
sur une page DLE → 0 saison). Chaque maillon :
- **recherche → sélection** : la session conserve les résultats
  COMPLETS (langue + slug) et la source va se détecte par l'URL
  (historique, favoris, bibliothèque compris) ;
- **fiche va ouverte hors recherche** : entrées reconstruites depuis
  les langues RÉELLES de la fiche (API episodes), jamais devinées ;
- **saisons → épisodes** : branche DLE (API episodes vf/vostfr) ;
- **lancement du lot** : joueurs des épisodes choisis résolus au
  lancement (miroirs par hébergeur, listes 1..3 + labels) — le moteur
  de téléchargement reçoit exactement les mêmes listes que WhatsApp,
  redondance anti-perte comprise ;
- **surveillance (watchlist)** : un suivi va compte par l'API DLE.

Trends/Random restent sur anime-sama (vivier réel du planning) —
prochaine étape si besoin.

### 9.44 — la clé arrive dans l'assistant `nv env`

Terrain owner 13/12 (écran `nv env` post-update 9.43) :
`NEBULA_DEFAULT_ANIME_SOURCE` existait mais n'apparaissait PAS dans
l'assistant. Ajoutée aux TROIS étages :
- **`nv env` (menu CLI)** : entrée dédiée + validation `as|va|jt` ;
- **dashboard (éditeur d'env)** : liste blanche NV_ENV_KEYS ;
- **bot** : propagation au process du moteur au démarrage (même
  mécanisme que les kill-switch sources).
Un changement via `nv env` prend effet au redémarrage suivant
(`nv restart` — l'éditeur dashboard redémarre déjà tout seul).

### 9.43 — catalogue par défaut réglable par env (as reste le défaut)

Owner 13/12 : « anime-sama reste utilisé — on veut juste pouvoir le
setter dans l'env (as=anime-sama, va=voiranime) ».
- **`NEBULA_DEFAULT_ANIME_SOURCE`** (dans `.env`) : `as` | `va` | `jt`
  — le catalogue utilisé quand l'utilisateur ne met PAS de drapeau ;
- **absent/vide → `as`** (décision owner 06/12 inchangée : anime-sama
  est et reste LE moteur par défaut) ; valeur invalide → `as` + warn,
  jamais de crash au boot ;
- le kill-switch 8.96 s'applique au choix env (as désactivé → va) ;
- le drapeau tapé (« va naruto », 9.42) reste TOUJOURS prioritaire
  sur l'env.

### 9.42 — choisir l'autre catalogue depuis Telegram (« va naruto »)

Owner 13/12 : « si anime-sama ne marche plus, on peut utiliser
voiranime.homes ? » — le 2e catalogue (va = domaine fourni par
l'owner en décembre) était déjà câblé mais **l'UI Telegram n'avait
aucun moyen de le choisir** : échec du catalogue par défaut =
recherche morte sans alternative affichée.
- tape **« va » devant le titre** (recherche classique ET inline) :
  « va naruto » → cherché sur l'autre catalogue ; « jt » idem ;
- l'écran d'échec du catalogue par défaut **propose l'alternative**
  (neutre, jamais de nom de source — 8.42) ;
- mono-source strict conservé (8.69) : c'est l'utilisateur qui
  bascule, aucun repli automatique.

Incident restauré au passage : le hiccup workspace avait revertu
`novabox.ts` avant le commit 9.40 — les tests 9.40 étaient partis
sans leur code (CI origin rouge depuis, watchés sur le mauvais run).
Code 9.40 (retry 502) ré-appliqué à l'identique, suite 2363/2363.

### 9.41 — la recherche survit aux blocs IP (index persisté + backoff)

Terrain 13/12 20:42 (après audit demandé) : l'IP du VPS s'est fait
**403-bloquer** par le site (vérifié vivant depuis une autre infra :
sitemap identique). Conséquence en cascade :
- l'index sitemap (2604 fiches) ne vivait qu'en **mémoire** → chaque
  redémarrage pendant un bloc = recherche **morte** (préchauffage 403,
  puis chaque requête retentait le réseau) ;
- chaque frappe inline retentait le sitemap → **martèlement** du site
  qui nous bloque (aggrave le bloc) ;
- Trends/saisons/épisodes restent dépendants du site (données vivantes)
  — c'est attendu et journalisé honnêtement.

Correctifs :
- **index PERSISTÉ sur disque** (`sama_catalog.json`, écriture
  atomique, re-validé au chargement : hôtes officiels, racines
  /catalogue/ uniquement) → un redémarrage pendant un bloc **sert
  l'index connu** (fiches réelles, jamais simulées) ;
- **backoff 90 s** après un échec réseau : une seule tentative par
  fenêtre — plus jamais une requête par frappe inline (esprit 9.24) ;
- le préchauffage du boot restaure l'index disque : « catalogue prêt »
  même pendant un bloc (provenance journalisée).

### 9.40 — pages catalogue résistantes au 502 du soir (audit complet fait)

Audit (demandé par l'owner après « j'en ai marre ») — conclusions :
- recherche RÉPARÉE par 9.39 (sitemap 2604 fiches, preuve dans les logs) ;
- le nouvel étage cassé : la **page saison** juste après sélection
  (`502 Bad Gateway` = erreur du **serveur anime-sama**, `timeout 8000`) ;
  le site est instable en **pointe du soir** (constaté aussi depuis une
  autre infra : sitemap/homepage répondent, pages catalogue non) ;
- **la requête la plus critique de la fiche était la SEULE sans retry** ;
- le repli `episodes.js` était un cadavre (404 en 9.20, 403 aujourd'hui).

Correctif (pattern déjà éprouvé 3× : recherche 9.19i, sonde langue,
téléchargements 9.37) :
- page saison **ET** page animé : **un seul nouvel essai 1,5 s plus tard**
  sur erreur transitoire uniquement (timeout/réseau, 429/502/503/504 ;
  un 404 reste définitif), timeout 8 → **12 s** (pages lourdes) ;
- repli episodes.js supprimé **après indisponibilité** de la page saison
  (gardé si la page est 200 muette — sécurité si le site revert) : plus
  aucune requête vers un endpoint mort.

### 9.32 — Favoris, historique, profil, Download Manager 2.0

- **⭐ Favoris** : bouton sur chaque fiche (indépendant des suivis), liste
  persistante `nv/data/favorites.json` — pagination, recherche locale,
  filtres RÉELS (langue observée, format saison/film/OAV, tri) ;
  genres/année/score : non publiés par anime-sama → jamais affichés ;
- **🕘 Historique** : recherches récentes (raccourcis ↻ sur 🔎), animés
  consultés, lots terminés — suppression unitaire, purge avec confirmation,
  caps 15/20/20 (`nv/data/history.json`) ;
- **📚 Bibliothèque** = hub : favoris, suivis, historique, téléchargements,
  **👤 Mon profil** (compteurs réels + préférences) ;
- **📥 Téléchargements 2.0** : en cours (barre + épisode courant + attente),
  terminés (avec tailles), échecs (avec cause) — données du MOTEUR novabox ;
  **↻ relance réelle des échoués** depuis le récap du lot ; pause/reprise/
  annulation non supportées par le moteur → aucun bouton simulé.

### 9.27 — Mode Inline (recherche depuis n'importe quelle conversation)

**Activation (une fois, via BotFather)** : `/setinline` → choisir le bot →
placeholder : `Search anime with nv...`. Le mode ne peut pas être activé par
API, uniquement par BotFather.

Ensuite, dans n'importe quel chat : `@<bot> naruto` — les résultats arrivent
directement dans la zone de saisie (affiche en vignette quand elle est
connue), sélection = fiche Premium Dark partagée + bouton **▶ Ouvrir dans
nv** (deep-link `t.me/<bot>?start=<slug>` → la fiche s'ouvre, parcours
complet). Requête vide = tendances du planning. Réponses : owner seul (les
autres utilisateurs voient une liste vide — bot privé, aucune donnée
personnelle dans les résultats partagés). Cache 5 min, pagination
`next_offset`, affiches en best-effort borné (2,2 s, page 1).

### 9.25-9.26 — Premium Dark + menu permanent + découverte + suivis

- **Premium Dark** : identité ◆ unifiée, affiches anime (fiche photo éditée
  en place), grille/qualité/lot relookés, un SEUL écran vivant par parcours ;
- **clavier permanent** (`/start`) : 🔎 Rechercher · 🔥 Trends · 🎲 Random ·
  📚 Bibliothèque · 🔔 Mes suivis · 📥 Téléchargements · ⚙️ Paramètres ·
  ❔ Aide — masquable (⚙️), la saisie libre reste la recherche ;
- **🔥 Trends** : animés en diffusion cette semaine (planning anime-sama —
  AUCUN classement inventé), classement = ordre de la page, pagination,
  fiche d'un clic ;
- **🎲 Random** : pioche dans ce vivier réel, évite les dernières pioches ;
- **🔔 suivis** : bouton Suivre sur fiche/grille (état réel, jamais de
  doublon), liste « Mes suivis » (dernier épisode connu, 🔔/🔕 par animé,
  retrait), **notifications automatiques** (vérification toutes les 30 min,
  pacing 1,5 s, plafond 10/cycle) — uniquement sur des épisodes RÉELLEMENT
  disponibles ; persistance `nv/data/watchlist.json` + `settings.json`
  (langue par défaut et notifications, modifiables à chaud).

## Sûreté

- **Privé par conception** : tout utilisateur ≠ `NV_OWNER_ID` est ignoré en
  silence ;
- secrets jamais renvoyés par l'API (masqués, écriture seule) ;
- liens : jetons 48 hex, TTL glissant, purge disque ;
- file sérialisée : un seul téléchargement à la fois (RAM partagée avec
  Nebula) ;
- crash du bot → relance auto (backoff 5 s → 60 s), le dashboard reste debout ;
- **TOUT le système novabox du bot WhatsApp est réutilisé TEL QUEL**
  (décision owner 13/12) : `nv/src/pipeline.ts` ne fait que ré-exporter
  `novabox.ts` et les services Nebula ; la livraison
  (`nv/src/delivery.ts`) est le cœur du batch novobox — jobs
  (batchDownloadManager), garde disque inter-bots (diskClaims), garde
  mémoire cgroup (memoryGuard), honnêteté qualité ffprobe (batchRecap),
  cache de réutilisation 24 h (mediaReuseStore), coffre de livraison 2 Go
  avec TTL glissant et sidecars persistés (tempDownloadManager) — les liens
  survivent même à un crash. Chaque épisode est livré dès qu'il est prêt ;
  l'étiquette qualité est vérifiée sur le fichier livré (corrigée si la
  source ment) ; getMe en boucle et erreurs loggées : ça ne crash jamais.
