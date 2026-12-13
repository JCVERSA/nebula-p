/**
 * nv — poster.ts : affiche d'un animé pour la fiche Telegram (9.25).
 *
 * La page catalogue de l'animé porte son affiche (og:image ou <img
 * class="affiche">). On la lit UNE fois (cache 30 min, positif ET négatif —
 * une page sans affiche n'est pas re-téléchargée) et on ne garde que l'URL :
 * c'est TELEGRAM qui télécharge l'image au sendPhoto (aucune dépendance,
 * aucun binaire, aucun stockage).
 *
 * Dégradation douce : réseau bloqué, page muette, URL cassée → null → la
 * fiche reste une carte texte. L'affiche est une décor, jamais un bloqueur.
 */

import axios from "axios";
import { animeProxyOptions } from "../../src/bot/services/scrapingProxy.js";

const POSTER_CACHE_TTL = 30 * 60_000;
const posterCache = new Map<string, { at: number; url: string | null }>();

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/**
 * Extraction PURE (testable) : og:image d'abord (ordre d'attributs
 * indifférent), puis la première <img> dont la classe évoque une affiche.
 * Les URLs relatives sont résolues contre la page.
 */
export function extractPosterUrl(html: string, pageUrl: string): string | null {
  const raw =
    /<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)["']/i.exec(html)?.[1] ||
    /<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:image["']/i.exec(html)?.[1] ||
    /<img[^>]+class=["'][^"']*(?:affiche|poster)[^"']*["'][^>]*src=["']([^"']+)["']/i.exec(html)?.[1] ||
    /<img[^>]+src=["']([^"']+)["'][^>]*class=["'][^"']*(?:affiche|poster)/i.exec(html)?.[1] ||
    null;
  if (!raw) return null;
  try {
    const url = new URL(raw, pageUrl);
    if (!/^https?:$/.test(url.protocol)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Affiche de l'animé (URL absolue) ou null — jamais d'exception. */
export async function fetchAnimePoster(animeUrl: string): Promise<string | null> {
  const key = String(animeUrl || "").trim();
  if (!/^https?:\/\//i.test(key)) return null;
  const hit = posterCache.get(key);
  if (hit && Date.now() - hit.at < POSTER_CACHE_TTL) return hit.url;
  let url: string | null = null;
  try {
    const res = await axios.get(key, {
      headers: { "User-Agent": BROWSER_UA },
      timeout: 6000,
      ...animeProxyOptions(),
    });
    if (res.status === 200) url = extractPosterUrl(String(res.data ?? ""), key);
  } catch {
    url = null; // réseau/proxy/403 → pas d'affiche, fiche texte
  }
  posterCache.set(key, { at: Date.now(), url });
  if (url) console.log(`[nv] affiche : ${url.slice(0, 90)}`);
  return url;
}
