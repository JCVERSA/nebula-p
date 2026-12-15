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
  return createHash("sha1").update(String(url || "")).digest("hex").slice(0, 16);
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

export interface TgInlineResult {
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
 * Construit l'URL de vignette d'un résultat — INJECTÉ par bot.ts (9.57) :
 * par défaut la route publique du bot (`<publicUrl>/t/<id>`, cache disque
 * côté serveur — cf. thumbs.ts) ; REND null pour « pas de vignette ».
 * Le catalogue sitemap ne porte PAS d'affiches : sans ce builder, les
 * résultats de recherche partent sans vignette (terrain 15/12 : zones
 * grises en inline).
 */
export type ThumbnailUrlFor = (it: InlineAnime) => string | null;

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
  opts?: { thumbnailUrlFor?: ThumbnailUrlFor },
): TgInlineResult[] {
  return items.map((it) => {
    const slug = slugOf(it.url);
    const link = slug ? deepLink(botUsername, slug) : null;
    const poster = it.posterUrl ?? null;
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
