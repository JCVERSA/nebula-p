/**
 * nv — trends.ts : 🔥 Trends et 🎲 Random (9.26, phase 3).
 *
 * Source de données RÉELLE et disponible : le planning d'anime-sama
 * (https://anime-sama.to/planning/) liste les animés en cours de diffusion
 * cette semaine, avec un lien vers leur page catalogue. C'est notre
 * « tendance » honnête : AUCUN classement inventé, AUCUNE statistique
 * fabriquée — l'ordre affiché est celui de la page (par jour de diffusion).
 *
 * Random pioche DANS ce vivier réel (les animés en diffusion) — jamais un
 * titre inventé.
 *
 * Cache 30 min (positif seulement : une page vide n'est pas cachée, on
 * retentera au prochain clic). Échec réseau → liste vide → message honnête.
 */

import axios from "axios";
import { animeProxyOptions } from "../../src/bot/services/scrapingProxy.js";
import { samaOrigin } from "../../src/bot/services/samaOrigin.js";

export interface TrendEntry {
  title: string;
  url: string;
}

const TRENDS_CACHE_TTL = 30 * 60_000;
let trendsCache: { at: number; entries: TrendEntry[] } | null = null;

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** Un titre lisible depuis un slug de catalogue (« one-piece » → « One Piece »). */
export function slugToTitle(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/**
 * Extraction PURE (testable) : tous les liens pointant vers une RACINE de
 * catalogue (…/catalogue/<slug>/ — pas un lien de saison), dédupliqués,
 * ordre de la page conservé. Le titre est le texte de l'ancre (ou dérivé du
 * slug si l'ancre est vide).
 */
export function extractPlanningEntries(html: string, base: string): TrendEntry[] {
  const seen = new Set<string>();
  const entries: TrendEntry[] = [];
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html)) !== null) {
    const href = m[1];
    const inner = m[2];
    let url: URL;
    try {
      url = new URL(href, base);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(url.protocol)) continue;
    // Même site que le planning uniquement (les liens externes sont ignorés).
    if (url.origin !== new URL(base).origin) continue;
    // Racine de catalogue uniquement : /catalogue/<slug>[/] — les liens de
    // saison (…/saison1/vostfr/) pointent vers des pages déjà couvertes.
    if (!/^\/catalogue\/[a-z0-9-]+\/?$/i.test(url.pathname)) continue;
    const canonical = `${url.origin}${url.pathname.replace(/\/?$/, "/")}`;
    if (seen.has(canonical)) continue;
    const slug = url.pathname.split("/").filter(Boolean).pop() || "";
    const text = inner
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&#0?39;|&apos;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&nbsp;/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const title = text.length >= 2 && text.length <= 90 ? text : slugToTitle(slug);
    if (!title) continue;
    seen.add(canonical);
    entries.push({ title, url: canonical });
    if (entries.length >= 120) break; // borné : une page planning reste ~< 120 titres
  }
  return entries;
}

/** Les animés en diffusion cette semaine (cache 30 min) — [] si indisponible. */
export async function fetchTrending(force = false): Promise<TrendEntry[]> {
  if (!force && trendsCache && Date.now() - trendsCache.at < TRENDS_CACHE_TTL) {
    return trendsCache.entries;
  }
  const origin = samaOrigin();
  const base = `${origin.replace(/\/?$/, "/")}planning/`;
  try {
    const res = await axios.get(base, {
      headers: { "User-Agent": BROWSER_UA },
      timeout: 9000,
      ...animeProxyOptions(),
    });
    if (res.status !== 200) return trendsCache?.entries ?? [];
    const entries = extractPlanningEntries(String(res.data ?? ""), base);
    if (entries.length > 0) {
      trendsCache = { at: Date.now(), entries };
      console.log(`[nv] trends : ${entries.length} animés en diffusion (planning)`);
    }
    return entries;
  } catch (e: any) {
    console.warn(`[nv] trends indisponibles : ${e?.message || e}`);
    return trendsCache?.entries ?? [];
  }
}

/** Test hook : reset du cache. */
export function resetTrendsCacheForTests(): void {
  trendsCache = null;
}

/**
 * 🎲 Random : pioche uniformément dans le vivier, en évitant les `avoid`
 * (dernières pioches de la session) tant que le vivier le permet.
 */
export function pickRandom(pool: TrendEntry[], avoid: string[] = []): TrendEntry | null {
  if (pool.length === 0) return null;
  const avoidSet = new Set(avoid);
  const candidates = pool.filter((e) => !avoidSet.has(e.url));
  const list = candidates.length > 0 ? candidates : pool;
  return list[Math.floor(Math.random() * list.length)];
}
