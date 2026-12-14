/**
 * nv — poster.ts : affiche d'un animé pour la fiche Telegram (9.25).
 *
 * La page catalogue de l'animé porte son affiche (og:image ou <img
 * class="affiche">). On la lit UNE fois (cache 30 min) et on ne garde que
 * l'URL : c'est TELEGRAM qui télécharge l'image au sendPhoto (aucune
 * dépendance, aucun binaire, aucun stockage).
 *
 * 9.37 (P2 — vitesse/inline) :
 *   - SINGLE-FLIGHT : N requêtes concurrentes pour la même page → UNE
 *     seule requête HTTP (les autres attendent le même résultat) ;
 *   - un échec RÉSEAU/timeout n'est PLUS caché comme « pas d'affiche »
 *     (avant : 30 min de fausse absence après un simple timeout) ; seul un
 *     200 SANS affiche est un « non » définitif (caché, comme avant) ;
 *   - plafond mémoire : 300 entrées (FIFO), la Map ne grandit plus sans
 *     borne ;
 *   - dégradation douce inchangée : réseau bloqué, page muette, URL
 *     cassée → null → fiche texte. L'affiche est une décor, jamais un
 *     bloqueur.
 */

import axios from "axios";
import { animeProxyOptions } from "../../src/bot/services/scrapingProxy.js";
import { BROWSER_UA as SHARED_BROWSER_UA } from "./http.js";

const POSTER_CACHE_TTL = 30 * 60_000;
const POSTER_CACHE_MAX = 300;
const posterCache = new Map<string, { at: number; url: string | null }>();
/** 9.37 : requêtes en cours (dédup — jamais deux fetch pour la même page). */
const posterInflight = new Map<string, Promise<string | null>>();

const BROWSER_UA = SHARED_BROWSER_UA; // 9.51 (F3) : constante partagée (http.ts)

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
  const inflight = posterInflight.get(key);
  if (inflight) return inflight; // 9.37 : dédup des requêtes concurrentes
  const task = (async (): Promise<string | null> => {
    let url: string | null = null;
    let definitive = false; // 9.37 : seul un 200 est une réponse définitive
    try {
      const res = await axios.get(key, {
        headers: { "User-Agent": BROWSER_UA },
        timeout: 6000,
        ...animeProxyOptions(),
      });
      if (res.status === 200) {
        url = extractPosterUrl(String(res.data ?? ""), key);
        definitive = true; // page lue : l'absence d'affiche est RÉELLE
      }
    } catch {
      url = null; // réseau/proxy/403/timeout → PAS de cache négatif (9.37)
    } finally {
      posterInflight.delete(key);
    }
    if (definitive) {
      posterCache.set(key, { at: Date.now(), url });
      if (posterCache.size > POSTER_CACHE_MAX) {
        const oldest = posterCache.keys().next().value;
        if (oldest !== undefined) posterCache.delete(oldest);
      }
    }
    if (url) console.log(`[nv] affiche : ${url.slice(0, 90)}`);
    return url;
  })();
  posterInflight.set(key, task);
  return task;
}

/** Test hook : purge des caches (jamais utilisé en production). */
export function resetPosterCacheForTests(): void {
  posterCache.clear();
  posterInflight.clear();
}
