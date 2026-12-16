/**
 * nv — inline.ts : recherche INLINE Telegram (9.27, phase 6).
 *
 * Le VRAI Inline Mode Bot API : l'owner tape « @nv_bot naruto » dans
 * N'IMPORTE QUELLE conversation, les résultats apparaissent dans sa zone de
 * saisie sans rien envoyer. Sélection → fiche Premium Dark partagée dans la
 * conversation + bouton deep-link vers le bot privé.
 *
 * Réutilisation maximale : les résultats viennent du MÊME moteur que la
 * recherche classique (searchAnime) et du vivier trends (planning) — cette
 * couche ne fait que MISE EN FORME + pagination, en fonctions PURES
 * (testables sans réseau).
 *
 * Confidentialité : les résultats partagés ne contiennent QUE des données du
 * catalogue (titre, sous-titre, affiche) — aucun nom, id ni préférence
 * d'utilisateur.
 */

import { createHash } from "crypto";
import { esc } from "./ui.js";

export interface InlineAnime {
  title: string;
  url: string;
  /** Sous-titre du catalogue (ou note trends) — affiché tel quel. */
  subtitle?: string;
  /** Affiche (URL) — uniquement si déjà connue, jamais devinée. */
  posterUrl?: string | null;
}

/** Identifiant STABLE d'un résultat : empreinte de l'URL catalogue (16 hex). */
export function inlineId(url: string): string {
  return createHash("sha1")
    .update(String(url || ""))
    .digest("hex")
    .slice(0, 16);
}

/** Slug de catalogue d'une URL anime-sama (« …/catalogue/dreamland/ » → dreamland). */
export function slugOf(url: string): string | null {
  try {
    const u = new URL(String(url || ""));
    const m = /^\/catalogue\/([a-z0-9-]+)\/?$/i.exec(u.pathname);
    return m ? m[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Deep-link vers la fiche dans le bot privé (≤ 64 octets, payload = slug). */
export function deepLink(botUsername: string, slug: string): string | null {
  if (!botUsername || !slug) return null;
  return `https://t.me/${botUsername}?start=${slug}`;
}

/** Découpe + next_offset (pagination inline). */
export function inlinePage(
  items: InlineAnime[],
  offset: string | number,
  per = 10,
): { slice: InlineAnime[]; nextOffset: string | null } {
  const start = Math.max(0, parseInt(String(offset ?? "0"), 10) || 0);
  const slice = items.slice(start, start + per);
  const nextOffset = start + per < items.length ? String(start + per) : null;
  return { slice, nextOffset };
}

export interface TgInlineArticleResult {
  type: "article";
  id: string;
  title: string;
  description: string;
  /**
   * 9.57 : le champ s'appelle `thumbnail_url` depuis Bot API 6.6 (mars
   * 2023) — l'ancien `thumb_url` n'est plus la forme documentée.
   */
  thumbnail_url?: string;
  input_message_content: {
    message_text: string;
    parse_mode: "HTML";
    link_preview_options: { url?: string; show_above_text?: boolean; is_disabled?: boolean };
  };
  reply_markup?: { inline_keyboard: Array<Array<{ text: string; url: string }>> };
}

/**
 * 9.60 : résultat INLINE « photo » NATIF. La sélection ENVOIE la vraie
 * affiche comme message photo (plus un article texte avec aperçu de lien).
 *
 *   - `photo_url` : JPEG servi par NOTRE route publique /p/<id> (≤ 5 Mo,
 *     cible ~≤ 1 Mo — cf. thumbs.ts) ;
 *   - `thumbnail_url` : petit JPEG (≤ 320×320) servi par /t/<id> ;
 *   - photo_width/photo_height : UNIQUES dimensions CONNUES (cache des
 *     conversions précédentes) — jamais devinées ;
 *   - `input_message_content` : INTERDIT ici (il remplacerait le message
 *     photo par du texte) — testé par la suite de régression.
 *
 * Limite documentée : les emojis custom (entités custom_emoji) sont
 * incompatibles avec parse_mode HTML (entités ET parse_mode s'excluent) —
 * les captions gardent les pictogrammes Unicode (◆ ℹ️ ▶), comme avant.
 */
export interface TgInlinePhotoResult {
  type: "photo";
  id: string;
  photo_url: string;
  thumbnail_url: string;
  photo_width?: number;
  photo_height?: number;
  title: string;
  description: string;
  caption: string;
  parse_mode: "HTML";
  reply_markup?: { inline_keyboard: Array<Array<{ text: string; url: string }>> };
}

/**
 * 9.61 : résultat inline PHOTO CACHÉE — l'affiche est HÉBERGÉE par Telegram
 * (file_id obtenu par un unique sendPhoto vers la destination de stockage
 * NV_MEDIA_STORAGE_CHAT_ID, jamais la conversation d'un utilisateur).
 * C'est le type OPTIMAL : rendu natif par le client, aucune dépendance à
 * notre serveur pour l'image.
 */
export interface TgInlineCachedPhotoResult {
  type: "photo";
  id: string;
  photo_file_id: string;
  title: string;
  description: string;
  caption: string;
  parse_mode: "HTML";
  reply_markup?: { inline_keyboard: Array<Array<{ text: string; url: string }>> };
}

export type TgInlineResult =
  TgInlineArticleResult | TgInlinePhotoResult | TgInlineCachedPhotoResult;

/**
 * Construit l'URL de vignette d'un résultat — INJECTÉ par bot.ts (9.57) :
 * par défaut la route publique du bot (`<publicUrl>/t/<id>`, cache disque
 * côté serveur — cf. thumbs.ts) ; REND null pour « pas de vignette ».
 * Le catalogue sitemap ne porte PAS d'affiches : sans ce builder, les
 * résultats de recherche partent sans vignette (terrain 15/12 : zones
 * grises en inline).
 */
export type ThumbnailUrlFor = (it: InlineAnime) => string | null;

/** Limite Bot API d'une caption de photo (caractères APRÈS analyse des entités). */
export const INLINE_CAPTION_MAX = 1024;
/** Consigne courte (mission 9.60 : ouvrir nv en privé pour la suite). */
const CAPTION_CONSIGNE = "▶ Ouvre le bot en privé : saisons, épisodes, téléchargement.";

/**
 * PUR : caption du message photo. Conserve l'information utile de la fiche
 * (titre GRAS, sous-titre du catalogue, consigne) en HTML ÉCHAPPÉ, et
 * respecte la limite 1024 : le budget du sous-titre est calculé sur le
 * texte VISIBLE (la limite Bot API s'applique après analyse des entités —
 * le balisage <b> ne compte pas).
 */
export function inlineCaption(title: string, subtitle?: string): string {
  const t = String(title ?? "")
    .trim()
    .slice(0, 200);
  let sub = subtitle ? String(subtitle).trim() : "";
  const headLen = `◆ nv · ${t}`.length + 1; // + retour ligne
  const tailLen = CAPTION_CONSIGNE.length + 1; // + retour ligne
  const subPrefix = "\u2139\ufe0f "; // préfixe de la ligne 2 (compte dans le visible)
  const budget = sub ? INLINE_CAPTION_MAX - headLen - tailLen - subPrefix.length : 0;
  if (sub.length > budget) sub = budget > 0 ? sub.slice(0, budget) : "";
  const lines = [`◆ nv · <b>${esc(t)}</b>`];
  if (sub) lines.push(`ℹ️ ${esc(sub)}`);
  lines.push(CAPTION_CONSIGNE);
  return lines.join("\n");
}

/**
 * Mise en forme des résultats (purs) : article avec affiche en vignette
 * quand elle est connue (ou via le builder injecté) ; message partagé =
 * fiche courte Premium Dark avec l'affiche en GRANDE prévisualisation ;
 * bouton deep-link uniquement quand l'URL porte un slug de catalogue
 * (reconstruction fiable côté bot).
 */
export function buildInlineResults(
  items: InlineAnime[],
  botUsername: string,
  opts?: {
    thumbnailUrlFor?: ThumbnailUrlFor;
    /**
     * 9.61 : file_id Telegram DÉJÀ enregistré pour l'affiche (lecture
     * cache, zéro réseau) — présent ⇒ résultat PHOTO CACHÉE, le rendu le
     * plus fiable (image hébergée par Telegram, aucune URL publique).
     */
    cachedPhotoFor?: (
      it: InlineAnime,
    ) => { fileId: string; width?: number; height?: number } | null;
    /** 9.60 : URL du JPEG plein (route /p/<id>) — présent ⇒ résultat PHOTO. */
    photoUrlFor?: ThumbnailUrlFor;
    /** 9.60 : dimensions CONNUES du JPEG (cache) — facultatif, jamais deviné. */
    photoSizeFor?: (it: InlineAnime) => { width: number; height: number } | null;
  },
): TgInlineResult[] {
  return items.map((it) => {
    const slug = slugOf(it.url);
    const link = slug ? deepLink(botUsername, slug) : null;
    const poster = it.posterUrl ?? null;
    // 9.61 : PHOTO CACHÉE (file_id Telegram) — priorité ABSOLUE : affiche
    // rendue nativement par le client, sélection = envoi de la vraie photo.
    // La légende porte l'information utile, le bouton deep-link reste.
    const cached = opts?.cachedPhotoFor?.(it) ?? null;
    if (cached && cached.fileId) {
      const cachedPhoto: TgInlineCachedPhotoResult = {
        type: "photo",
        id: inlineId(it.url),
        photo_file_id: cached.fileId,
        title: it.title,
        description: it.subtitle ? String(it.subtitle).slice(0, 64) : "Catalogue anime-sama",
        caption: inlineCaption(it.title, it.subtitle),
        parse_mode: "HTML",
      };
      if (link) {
        cachedPhoto.reply_markup = {
          inline_keyboard: [[{ text: "▶️ Ouvrir dans nv", url: link }]],
        };
      }
      return cachedPhoto;
    }
    // 9.60 : résultat PHOTO natif dès qu'une URL publique d'affiche existe.
    // La sélection enverra la VRAIE photo (avec caption + bouton) — plus un
    // article texte. Pas de input_message_content (il remplacerait la photo).
    const photoUrl = opts?.photoUrlFor?.(it) ?? null;
    if (photoUrl) {
      const photo: TgInlinePhotoResult = {
        type: "photo",
        id: inlineId(it.url),
        photo_url: photoUrl,
        thumbnail_url: opts?.thumbnailUrlFor?.(it) ?? photoUrl,
        title: it.title,
        description: it.subtitle ? String(it.subtitle).slice(0, 64) : "Catalogue anime-sama",
        caption: inlineCaption(it.title, it.subtitle),
        parse_mode: "HTML",
      };
      const size = opts?.photoSizeFor?.(it) ?? null;
      if (size && size.width > 0 && size.height > 0) {
        photo.photo_width = size.width;
        photo.photo_height = size.height;
      }
      if (link) {
        photo.reply_markup = {
          inline_keyboard: [[{ text: "▶️ Ouvrir dans nv", url: link }]],
        };
      }
      return photo;
    }
    // 9.58 : quand le builder est injecté (URL publique), la vignette ET la
    // GRANDE prévisualisation partagent la même URL — NOTRE route /t/<id>,
    // que le récupérateur d'images de Telegram peut TOUJOURS joindre (le CDN
    // source le rejette : 403 datacenter, cause 9.57). Image garantie : vraie
    // affiche en cache, sinon image de remplacement (jamais d'aperçu coupé).
    const thumb = opts?.thumbnailUrlFor?.(it) ?? null;
    const lines = [`◆ nv · <b>${esc(it.title)}</b>`];
    if (it.subtitle) lines.push(`ℹ️ ${esc(it.subtitle)}`);
    lines.push("▶ Ouvre le bot en privé : saisons, épisodes, téléchargement.");
    const result: TgInlineResult = {
      type: "article",
      id: inlineId(it.url),
      title: it.title,
      description: it.subtitle ? String(it.subtitle).slice(0, 64) : "Catalogue anime-sama",
      input_message_content: {
        message_text: lines.join("\n"),
        parse_mode: "HTML",
        // 9.58 : aperçu = NOTRE image (grande, AU-DESSUS du texte) quand le
        // builder existe ; sinon l'affiche directe si connue (ancien
        // comportement) ; jamais d'aperçu coupé sans raison.
        link_preview_options: thumb
          ? { url: thumb, show_above_text: true }
          : poster
            ? { url: poster, show_above_text: true }
            : { is_disabled: true },
      },
    };
    // 9.57 : vignette = builder injecté (route publique) ; sinon l'affiche
    // directe quand elle est connue (ancien comportement, champ renommé).
    const thumbnail = thumb ?? poster ?? null;
    if (thumbnail) result.thumbnail_url = thumbnail;
    if (link) {
      result.reply_markup = {
        inline_keyboard: [[{ text: "▶️ Ouvrir dans nv", url: link }]],
      };
    }
    return result;
  });
}
