# nv — emojis custom Telegram (9.55 / 9.56)

Identité visuelle du bot via **emojis custom Telegram**, branchés sur le
registre sémantique de `nv/src/emoji.ts` (9.55) — **58 identifiants** →
glyphe Unicode de repli → `custom_emoji_id` configuré.

## État (9.56) : PROPOSITION — approbation owner en attente

- ✅ Infrastructure 9.55 (registre, `NV_CUSTOM_EMOJIS`, transform `tg-emoji`,
  repli Unicode automatique) — committée (`9fded7a`).
- ✅ Collection proposée : **58/58 couverts**, Microsoft Fluent Emoji (Color),
  convertis en WebP 100×100 (transparence, 231 Ko au total).
- ✅ Workflow de création Telegram : `nv emoji check | deploy | ids`.
- ⏳ **Assets NON committés** (`sources/`, `webp/`, `preview.html`) : la
  collection est une proposition — rien n'est définitif tant que l'owner
  n'a pas approuvé. Après approbation : `git add nv/emoji` puis sync.
- ⏳ Aucune création Telegram effectuée, aucun `custom_emoji_id` inventé.

## Arborescence

| Chemin | Rôle |
| --- | --- |
| `collection.json` | **Manifeste** (committé) : clé, glyphe, `emojiList`, mots-clés, fichiers, catégorie, provenance (dépôt/commit/URL), licence. |
| `sources/*.svg` | Originaux téléversés, renommés par clé (non committés — proposition). |
| `webp/*.webp` | WebP **exactement 100×100**, transparence préservée, `fit: contain` (jamais de déformation). Format statique exigé par Telegram. |
| `preview.html` | Prévisualisation AUTONOME (WebP incrustés base64) — à ouvrir pour la revue. |
| `ids.json` | Écrit par `nv emoji deploy` : correspondance clé → custom_emoji_id (après création réelle). |
| `ATTRIBUTIONS.md`, `LICENSE-fluentui-emoji.txt` | Licences + notices (MIT). |
| `COLLECTION.md` | Table de mapping lisible (générée). |

## Pipeline (indépendant de la source)

```sh
# 1) conversion (dev uniquement — sharp n'entre JAMAIS dans le package.json) :
npm install --no-save sharp
node scripts/nv-emoji-convert.mjs          # sources/*.svg → webp/*.webp 100×100
node scripts/nv-emoji-preview.mjs          # régénère preview.html
# 2) vérification :
node scripts/nv-emoji-convert.mjs --check  # dimensions/alpha/poids
```

Changer de source (emoji.gg CC-BY, Twemoji, dessins propres) = remplacer les
fichiers dans `sources/`, mettre à jour `collection.json` (provenance +
licence), relancer. Le registre 9.55 et le bot ne bougent pas.

## Workflow Telegram (à exécuter par l'owner, sur le serveur)

```sh
nv emoji check     # jeton, bot, nom du set, 58 fichiers, plan 50+8, éligibilité
nv emoji deploy    # createNewStickerSet (50) + addStickerToSet (8) + getStickerSet
                    # → ids.json + ligne NV_CUSTOM_EMOJIS + message de test
nv emoji ids       # relit le set existant → régénère la ligne
```

Puis activation (geste CONSCIENT, jamais automatique) :
`nv env set NV_CUSTOM_EMOJIS "search=…,trending=…"` (ou dashboard →
Emojis custom). Relecture à chaud — sans redémarrage.

## Exigences Telegram (vérifiées sur les docs Bot API)

- **Créer le set** : n'importe quel bot ; l'owner (user_id) doit avoir
  DÉMARRÉ le bot. Nom : `nv_visual_by_<bot_username>` (minuscules, commence
  par une lettre, pas de double underscore, ≤ 64). 1-50 stickers initiaux
  (58 → 50 + 8 `addStickerToSet`). `format: "static"` requis (Bot API 7.2).
  Custom emoji statique : **WebP exactement 100×100** (transparence OK).
- **Utiliser dans les messages** (seul ce qui est restreint) : owner du bot
  avec **Telegram Premium** (privé/groupes/supergroupes) OU bot avec
  **username acheté sur Fragment**. Sinon Telegram rejette le message → le
  repli Unicode automatique (9.55) garde le bot 100 % fonctionnel (log
  `[nv] emojis custom refusés…`).

## Animate (hors périmètre 9.56)

Les emojis animés exigent TGS ou WEBM (pas le WebP) : conversion et
compatibilité NON vérifiées — à instruire séparément si l'owner le demande.
