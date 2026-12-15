/**
 * nv — emoji.ts : identité visuelle du bot via EMOJIS CUSTOM Telegram.
 *
 * 9.55 (owner — identité visuelle) : donner à nv un langage visuel propre
 * SANS toucher aux écrans. Architecture en 3 couches, totalement découplée
 * de la SOURCE des emojis (assets Discord, emoji.gg, dessins propres…) :
 *
 *   1. REGISTRE SÉMANTIQUE (ce fichier) : clé → glyphe Unicode RÉELLEMENT
 *      utilisé par les écrans (inventaire exhaustif de bot.ts/tg.ts/
 *      ui.ts/inline.ts/botserver.ts/batchpages.ts). Jamais d'id brut
 *      dispersé dans le code : tout passe par ces clés.
 *   2. CONFIGURATION (nv/.env, clé NV_CUSTOM_EMOJIS) : associations
 *      clé=custom_emoji_id fournies par l'OWNER. Format :
 *        NV_CUSTOM_EMOJIS=search=5367326172928956354,trending=5368771868…
 *      Séparateurs , ; ou retour à la ligne ; ids NUMÉRIQUES uniquement ;
 *      clés inconnues ou ids invalides IGNORÉES (jamais de rejet global).
 *      Relecture à chaud par mtime (comme 9.53/9.54b) : aucune valeur
 *      n'est figée au boot. La variable d'environnement du process
 *      (NV_CUSTOM_EMOJIS) prime sur le fichier si elle est DÉFINIE.
 *   3. TRANSFORM (tg.ts) : juste avant l'envoi, chaque glyphe configuré
 *      devient <tg-emoji emoji-id="ID">…</tg-emoji> (parse_mode HTML —
 *      AUCUN calcul d'offset : la balise produit l'entité custom_emoji).
 *
 * GARANTIES (contractuelles) :
 *   - ZÉRO id configuré → les messages partent OCTET POUR OCTET identiques
 *     à avant (fast-path : la chaîne n'est même pas parcourue) ;
 *   - le bot reste 100 % fonctionnel sans aucun emoji configuré ;
 *   - id manquant → glyphe Unicode actuel (le fallback EST l'écran d'aujourd'hui) ;
 *   - rejet Telegram (« can't parse entities », bot non éligible) → UN seul
 *     renvoi de secours avec le markup retiré (repli Unicode) — jamais de
 *     boucle, jamais de texte perdu (voir tg.ts call()) ;
 *   - les LIBELLÉS DE BOUTONS gardent l'Unicode (le champ icon_custom_emoji_id
 *     des boutons suit la même éligibilité et n'apporte rien de fiable ici).
 *
 * ÉLIGIBILITÉ (à lire AVANT de configurer des ids — Bot API 9.4, févr. 2026) :
 * un bot ne peut émettre des entités custom_emoji que si son owner a un
 * abonnement Telegram Premium (messages du bot en privé/groupe/supergroupe)
 * OU si le bot porte un username acheté sur Fragment. SINON Telegram rejette
 * le message entier (HTTP 400 « can't parse entities ») — d'où le repli de
 * secours automatique ci-dessus, qui garde le bot vivant dans tous les cas.
 *
 * OBTENTION des ids (chaîne indépendante de la source des dessins) :
 *   stickers 100×100 WebP (ou TGS animé / WEBM vidéo) → createNewStickerSet
 *   (sticker_type "custom_emoji", nom finissant par _by_<bot>) → getStickerSet
 *   → custom_emoji_id de chaque autocollant → les reporter ici via
 *   NV_CUSTOM_EMOJIS. Les DESSINS peuvent venir de n'importe où (voir le
 *   rapport sources : emoji.gg licences CC-BY/WTFPL, Twemoji CC-BY 4.0,
 *   Fluent MIT, OpenMoji CC BY-SA… ; discords.com = licence floue).
 *
 * Le contenu d'une balise <tg-emoji> DOIT être un emoji valide (c'est le
 * repli affiché dans les notifications système et par les destinataires non
 * Premium). Les glyphes à présentation TEXTE reçoivent donc U+FE0F dans la
 * balise (ex. ✖ → ✖️) : présentation emoji explicite, glyphe inchangé hors
 * balise. Les caractères qui ne sont PAS des emojis (◆ ◆ de NV_MARK, ★, ✓,
 * ▸, ↕…) sont volontairement ABSENTS du registre : un tg-emoji ne peut pas
 * les contenir — le logo « ◆ » ne passe donc pas par ici (décision owner :
 * changer le glyphe de marque serait un autre chantier).
 */
import fs from "fs";
import { readNvEnvFile } from "./env.js";
import { nvEnvFile } from "./paths.js";

// ─── Registre sémantique ─────────────────────────────────────────────────────

/** Identifiants sémantiques — un par GLYPHE réellement utilisé dans les écrans. */
export type CustomEmojiKey =
  // Recherche / découverte
  | "search" // 🔎 recherche, mode inline
  | "trending" // 🔥 trends
  | "random" // 🎲 hasard
  | "library" // 📚 bibliothèque / coffre
  | "book" // 📖 saisons, catalogue
  | "globe" // 🌐 langue, « ouvrir tous »
  | "anime" // 🎬 fiche animé
  | "film" // 🎞 films / OAV
  | "seasons" // 🔢 choix de saison
  | "play" // ▶️ lire en ligne
  // Téléchargements
  | "download" // ⬇️ bouton/lien télécharger
  | "downloads" // 📥 menu téléchargements
  | "downloading" // ⏳ progression, attente
  | "zip" // 📦 lot multi-épisodes
  | "save" // 💾 sauvegarde de fichier
  | "disc" // 💿 livraison directe
  | "tv" // 📺 lecteur vidéo
  // Statut
  | "success" // ✅ réussite
  | "error" // ❌ échec
  | "warning" // ⚠️ avertissement
  | "denied" // ⛔ accès refusé
  | "info" // ℹ️ information
  | "tip" // 💡 conseil
  | "help" // ❔ aide
  | "live" // 🔴 état actif
  | "link" // 🔗 liens
  // Navigation
  | "back" // ⬅️ retour
  | "prev" // ◀️ page précédente
  | "rewind" // ⏪ début
  | "forward" // ⏩ fin
  | "skip" // ⏬ bas de liste
  | "pause" // ⏸️ pause
  | "refresh" // 🔄 rafraîchir
  | "repeat" // 🔁 relancer
  | "remove" // ✖ retirer
  | "checkbox" // ☑ coché
  // Espace personnel
  | "favorite" // ⭐ favoris
  | "bell" // 🔔 suivis + notifications
  | "mute" // 🔕 suivi muet
  | "user" // 👤 profil
  | "users" // 👥 comptes
  | "owner" // 👑 propriétaire
  | "history" // 🕘 horodatages
  | "clock" // 🕐 délai/restant
  | "key" // 🔑 accès
  | "lock" // 🔒 verrouillé
  | "id" // 🆔 identifiant
  | "edit" // 📝 saisie/édition
  // Admin / réglages
  | "settings" // ⚙️ paramètres
  | "statistics" // 📊 statistiques
  | "purge" // 🧹 purge
  | "delete" // 🗑️ suppression
  | "shield" // 🛡️ sécurité, bans
  | "balance" // ⚖️ limites
  | "keyboard" // ⌨️ clavier
  // Accents visuels (ui.ts — pastilles qualité)
  | "accent_purple" // 🟣 1080P
  | "accent_blue" // 🔵 720P
  | "bolt"; // ⚡ rapide

export interface CustomEmojiSpec {
  /** Glyphe EXACT tel qu'il apparaît dans les écrans (le repli = l'écran d'aujourd'hui). */
  readonly fallback: string;
  /** Contenu de la balise <tg-emoji> lorsqu'il diffère du glyphe (ajout d'U+FE0F : présentation emoji). */
  readonly content?: string;
}

/**
 * Registre clé → glyphe. Les fallbacks sont recopiés À L'IDENTIQUE depuis
 * les sources (test d'intégrité : chaque fallback doit exister dans
 * bot.ts/tg.ts/ui.ts/… sinon le registre a dérivé). Étendre = ajouter une
 * clé ici (et la déclarer dans CustomEmojiKey) — rien d'autre à toucher.
 */
export const CUSTOM_EMOJI_REGISTRY: Readonly<Record<CustomEmojiKey, CustomEmojiSpec>> = {
  search: { fallback: "🔎" },
  trending: { fallback: "🔥" },
  random: { fallback: "🎲" },
  library: { fallback: "📚" },
  book: { fallback: "📖" },
  globe: { fallback: "🌐" },
  anime: { fallback: "🎬" },
  film: { fallback: "🎞", content: "🎞️" },
  seasons: { fallback: "🔢" },
  play: { fallback: "▶️" },
  download: { fallback: "⬇️" },
  downloads: { fallback: "📥" },
  downloading: { fallback: "⏳" },
  zip: { fallback: "📦" },
  save: { fallback: "💾" },
  disc: { fallback: "💿" },
  tv: { fallback: "📺" },
  success: { fallback: "✅" },
  error: { fallback: "❌" },
  warning: { fallback: "⚠️" },
  denied: { fallback: "⛔" },
  info: { fallback: "ℹ️" },
  tip: { fallback: "💡" },
  help: { fallback: "❔" },
  live: { fallback: "🔴" },
  link: { fallback: "🔗" },
  back: { fallback: "⬅️" },
  prev: { fallback: "◀️" },
  rewind: { fallback: "⏪" },
  forward: { fallback: "⏩" },
  skip: { fallback: "⏬" },
  pause: { fallback: "⏸️" },
  refresh: { fallback: "🔄" },
  repeat: { fallback: "🔁" },
  remove: { fallback: "✖", content: "✖️" },
  checkbox: { fallback: "☑", content: "☑️" },
  favorite: { fallback: "⭐" },
  bell: { fallback: "🔔" },
  mute: { fallback: "🔕" },
  user: { fallback: "👤" },
  users: { fallback: "👥" },
  owner: { fallback: "👑" },
  history: { fallback: "🕘" },
  clock: { fallback: "🕐" },
  key: { fallback: "🔑" },
  lock: { fallback: "🔒" },
  id: { fallback: "🆔" },
  edit: { fallback: "📝" },
  settings: { fallback: "⚙️" },
  statistics: { fallback: "📊" },
  purge: { fallback: "🧹" },
  delete: { fallback: "🗑️" },
  shield: { fallback: "🛡️" },
  balance: { fallback: "⚖️" },
  keyboard: { fallback: "⌨️" },
  accent_purple: { fallback: "🟣" },
  accent_blue: { fallback: "🔵" },
  bolt: { fallback: "⚡" },
};

/** Clé d'env portant les associations sémantiques (lue à chaud, jamais au boot seul). */
export const NV_CUSTOM_EMOJIS_KEY = "NV_CUSTOM_EMOJIS";

const CUSTOM_EMOJI_ID_RE = /^\d{1,21}$/; // id Telegram : entier positif (64 bits)

/**
 * Parse PUR de la valeur NV_CUSTOM_EMOJIS → { ids, ignorés }.
 * Format « clé=id » séparées par , ; ou saut de ligne ; espaces tolérés ;
 * clé inconnue ou id non numérique ignorée (et rapportée) ; en cas de
 * doublon la DERNIÈRE valeur gagne ; valeur vide → aucune association.
 */
export function parseCustomEmojiConfig(raw: string | undefined): {
  ids: Partial<Record<CustomEmojiKey, string>>;
  ignored: string[];
} {
  const ids: Partial<Record<CustomEmojiKey, string>> = {};
  const ignored: string[] = [];
  if (!raw) return { ids, ignored };
  for (const chunk of String(raw).split(/[,;\n]/)) {
    const entry = chunk.trim();
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq <= 0) {
      ignored.push(entry);
      continue;
    }
    const key = entry.slice(0, eq).trim();
    const id = entry.slice(eq + 1).trim();
    const known = (Object.keys(CUSTOM_EMOJI_REGISTRY) as CustomEmojiKey[]).includes(
      key as CustomEmojiKey,
    );
    if (!known || !CUSTOM_EMOJI_ID_RE.test(id)) {
      ignored.push(entry);
      continue;
    }
    (ids as Record<string, string>)[key] = id;
  }
  return { ids, ignored };
}

// ─── Configuration à chaud (mtime du fichier, comme 9.53/9.54b) ─────────────

let cachedIds: ReadonlyMap<string, string> = new Map();
let cachedSource = "";
let cachedMtimeMs: number | null = null;

/** Tests : vide le cache (mtime/process.env peuvent ne rien changer en test). */
export function resetCustomEmojiCacheForTests(): void {
  cachedIds = new Map();
  cachedSource = "";
  cachedMtimeMs = null;
}

/**
 * Associations actives. Priorité : variable d'environnement du process si
 * DÉFINIE (même vide = coupé — pratique CI/Railway), sinon nv/.env relu par
 * mtime (édition dashboard/CLI sans redémarrage). Échec de lecture = état
 * courant conservé (sûr), fichier absent = aucune association.
 */
function activeIds(): ReadonlyMap<string, string> {
  const fromProcess = process.env[NV_CUSTOM_EMOJIS_KEY];
  if (fromProcess !== undefined) {
    if (fromProcess !== cachedSource) {
      const { ids, ignored } = parseCustomEmojiConfig(fromProcess);
      cachedSource = fromProcess;
      cachedIds = new Map(Object.entries(ids));
      if (cachedIds.size > 0) {
        console.log(`[nv] emojis custom : ${cachedIds.size} actif(s) (process env)`);
      }
      if (ignored.length > 0) {
        console.warn(
          `[nv] emojis custom : ${ignored.length} entrée(s) ignorée(s) — clé inconnue ou id invalide`,
        );
      }
    }
    return cachedIds;
  }
  let mtime: number | null = null;
  try {
    mtime = fs.statSync(nvEnvFile()).mtimeMs;
  } catch {
    mtime = null; // fichier absent → configuration vide (état par défaut, sûr)
  }
  if (mtime === null) {
    if (cachedMtimeMs !== null || cachedIds.size > 0) {
      cachedMtimeMs = null;
      cachedIds = new Map();
      cachedSource = "";
    }
    return cachedIds;
  }
  if (mtime === cachedMtimeMs) return cachedIds;
  cachedMtimeMs = mtime;
  const raw = readNvEnvFile()[NV_CUSTOM_EMOJIS_KEY] ?? "";
  const { ids, ignored } = parseCustomEmojiConfig(raw);
  cachedIds = new Map(Object.entries(ids));
  cachedSource = raw;
  if (cachedIds.size > 0) {
    console.log(`[nv] emojis custom : ${cachedIds.size} actif(s) — identité visuelle armée`);
  }
  if (ignored.length > 0) {
    console.warn(
      `[nv] emojis custom : ${ignored.length} entrée(s) ignorée(s) — clé inconnue ou id invalide`,
    );
  }
  return cachedIds;
}

/** Nombre d'emojis custom configurés (0 = fonctionnalité éteinte, coût nul). */
export function customEmojiCount(): number {
  return activeIds().size;
}

/**
 * Markup d'UNE clé : <tg-emoji emoji-id="ID">contenu</tg-emoji> si un id est
 * configuré, SINON le glyphe Unicode seul (comportement d'origine). C'est
 * l'API des futurs écrans qui voudraient composer finement ; les écrans
 * existants passent par applyCustomEmojis (aucun écran à modifier).
 */
export function emojiMarkup(key: CustomEmojiKey): string {
  const id = activeIds().get(key);
  const spec = CUSTOM_EMOJI_REGISTRY[key];
  if (!id || !spec) return spec ? spec.fallback : "";
  return `<tg-emoji emoji-id="${id}">${spec.content ?? spec.fallback}</tg-emoji>`;
}

// ─── Transform final (HTML Telegram) et repli de secours ────────────────────

/**
 * Transform d'un texte HTML PRÊT À ENVOYER : chaque glyphe du registre qui a
 * un id configuré est enveloppé dans sa balise <tg-emoji>. Sans aucune
 * configuration la chaîne revient OCTET POUR OCTET identique (fast-path).
 * Aucune connaissance des offsets : la balise produit l'entité custom_emoji.
 */
export function applyCustomEmojis(html: string): string {
  const ids = activeIds();
  if (ids.size === 0) return html;
  let out = html;
  for (const [key, id] of ids) {
    const spec = CUSTOM_EMOJI_REGISTRY[key as CustomEmojiKey];
    if (!spec || !out.includes(spec.fallback)) continue;
    out = out
      .split(spec.fallback)
      .join(`<tg-emoji emoji-id="${id}">${spec.content ?? spec.fallback}</tg-emoji>`);
  }
  return out;
}

/** Retire TOUT markup tg-emoji d'une chaîne (repli Unicode — même glyphe). */
export function stripCustomEmoji(html: string): string {
  if (!html.includes("<tg-emoji")) return html;
  return html.replace(/<tg-emoji\b[^>]*>([^<]*)<\/tg-emoji>/g, "$1");
}

/** Contenu d'un markup tg-emoji ? (params d'appel Telegram, récursif). */
export function customEmojiMarkupIn(value: unknown): boolean {
  if (typeof value === "string") return value.includes("<tg-emoji");
  if (Array.isArray(value)) return value.some(customEmojiMarkupIn);
  if (value && typeof value === "object") {
    return Object.values(value).some(customEmojiMarkupIn);
  }
  return false;
}

/**
 * Copie PROFONDE des params d'appel avec tout markup tg-emoji retiré
 * (repli Unicode de secours). Ne modifie JAMAIS l'entrée — utilisée pour
 * LE renvoi unique après un rejet « can't parse entities » (tg.ts call()).
 * Les libellés de boutons ne contiennent jamais ce markup : ils ressortent
 * à l'identique.
 */
export function stripCustomEmojiDeep<T>(value: T): T {
  if (typeof value === "string") return stripCustomEmoji(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => stripCustomEmojiDeep(v)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = stripCustomEmojiDeep(v);
    }
    return out as unknown as T;
  }
  return value;
}
