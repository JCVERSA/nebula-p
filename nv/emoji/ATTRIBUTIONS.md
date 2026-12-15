# Attributions — collection d'emojis custom nv (9.56)

Chaque entrée de `collection.json` porte sa provenance (dépôt, commit, chemin,
URL) et sa licence : **le manifeste fait foi**, cette page en donne la vue
lisible et conserve les textes de licence complets.

## Microsoft Fluent Emoji (les 58 entrées intégrées)

- **Dépôt** : https://github.com/microsoft/fluentui-emoji
- **Commit exact** : `1ffb34c752ecf5d402f04cfb4b392c77f57c54bc`
- **Variantes utilisées** : `assets/<nom>/Color/<nom>_color.svg` (vectoriel,
  32×32 d'origine — rasterisé en WebP 100×100 sans déformation, `fit: contain`)
- **Licence** : MIT — © Microsoft Corporation. Texte intégral :
  `LICENSE-fluentui-emoji.txt` (copie du commit cité).
- **Obligation** : conserver la notice de copyright et de permission avec les
  copies (ce fichier + le .txt la transportent). Aucune attribution à
  l'affichage n'est exigée ; modifications autorisées (nous n'en faisons aucune
  — seule la mise à l'échelle 100×100).
- **URL par emoji** : champ `source.url` de chaque entrée du manifeste
  (lien blob GitHub ancré sur le commit).

## Alternatives documentées (non utilisées dans cette proposition)

- **Twemoji** (fork maintenu jdecked) — artwork CC-BY 4.0, code MIT :
  https://github.com/jdecked/twemoji — crédit à afficher
  (« Twemoji graphics, CC-BY 4.0 ») si utilisés un jour. Noms de fichiers =
  points de code Unicode (trivial à mapper).
- **emoji.gg** — licences PAR EMOJI (Basic / Basic+credits / Streamer /
  **CC-BY 4.0 / WTFPL**) : seuls les items CC-BY ou WTFPL sont réutilisables
  proprement ; vérifier le badge de licence sur CHAQUE page emoji
  (https://emoji.gg — pas de licence globale).
- **OpenMoji** — CC BY-SA 4.0 (share-alike) : https://openmoji.org
- **Noto Emoji** — images Apache 2.0 / fonts OFL :
  https://github.com/googlefonts/noto-emoji
- **discords.com** — inspiration visuelle uniquement : contenu user-generated
  SANS licence par emoji (DMCA/ToS) — ne pas réutiliser les fichiers.

## Règle du projet

Toute nouvelle source suit le même chemin : fichiers dans `sources/`,
entrée dans `collection.json` (provenance + licence), conversion
`scripts/nv-emoji-convert.mjs`, régénération de cette page si la licence
exige une attribution visible.
