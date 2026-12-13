/**
 * nv — trends.ts : 🔥 Trends et 🎲 Random (9.26/9.33, phase 3).
 *
 * Source de données RÉELLE : la page d'accueil d'anime-sama (« Saison N en
 * cours ») — les animés EN DIFFUSION, avec affiche, statut et disponibilité
 * VF/VOSTFR LUE sur la page. AUCUN classement inventé : l'ordre affiché est
 * celui de la page.
 *
 * Terrain 13/12 (owner) : « Tendances indisponibles » — l'ancien extracteur
 * cherchait des liens RACINE /catalogue/<slug>/ sur /planning/ ; or cette
 * URL redirige sur la homepage, dont les liens sont tous au NIVEAU SAISON
 * (/catalogue/<slug>/saison2/vostfr/). 9.33 : on lit la homepage et ses
 * liens de saison, et on en déduit racine + affiche + statut + langues.
 *
 * 9.33b (terrain 17:22 : toujours « indisponible » après le fix extracteur) :
 * la RECHERCHE marche car elle résout le domaine COURANT via
 * `await ensureSamaOrigin()` (le lanceur anime-sama.pw) AVANT de fetcher ;
 * fetchTrending tapait le repli anime-sama.to — qui 404 (déménagement).
 * On suit exactement le chemin de la recherche : résolution d'abord, et
 * 2ᵉ tentative avec re-résolution FORCÉE (domaine bougé en cours de route).
 *
 * Cache 30 min (positif seulement : une page vide n'est pas cachée). Échec
 * réseau → liste vide → message honnête + cause exacte (log + écran).
 */

import axios from "axios";
import { animeProxyOptions } from "../../src/bot/services/scrapingProxy.js";
import { ensureSamaOrigin, samaTrustedHosts } from "../../src/bot/services/samaOrigin.js";

export interface TrendEntry {
  title: string;
  /** RACINE du catalogue (fiche) — dérivée des liens de saison de la page. */
  url: string;
  /** Affiche LUE sur la page (img/grandes/<slug>-1280.webp). */
  posterUrl?: string;
  /** Statut réel lu sur la page (« Saison 2 en cours »). */
  status?: string;
  /** Langues réellement proposées par la page pour cet animé. */
  langs?: string[];
}

const TRENDS_CACHE_TTL = 30 * 60_000;
let trendsCache: { at: number; entries: TrendEntry[] } | null = null;
/** Dernière cause d'échec (affichée honnêtement à l'écran, vide si OK). */
let trendsError: string | null = null;

/** Pur : dernière cause d'indisponibilité (null = dernière lecture OK). */
export function lastTrendsError(): string | null {
  return trendsError;
}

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

function stripTags(text: string): string {
  return String(text || "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

interface SlugInfo {
  origin: string;
  langs: Set<string>;
  maxSeason: number;
  firstAt: number;
}

/**
 * Extraction PURE (testable) de la homepage « en cours » :
 *   - ANCRAGES : tout lien /catalogue/<slug>/(saisonN|film|oav)/(vostfr|vf)/
 *     (absolu ou relatif — l'origine des LIENS fait foi, elle suit les
 *     déménagements du site) ;
 *   - AFFICHES : img src …/img/grandes/<slug>-1280.webp (convention de la
 *     page : le nom du fichier EST le slug) ;
 *   - TITRES : le premier <h2> qui suit l'affiche de la carte (repli :
 *     titre dérivé du slug) ;
 *   - STATUT : le premier « Saison N en cours » après l'affiche ;
 *   - une seule entrée par slug, ORDRE de la page conservé, cap 120.
 */
export function extractPlanningEntries(html: string, pageUrl: string): TrendEntry[] {
  // 1. Affiches (slug + URL absolue + position).
  const posters = new Map<string, { url: string; at: number }>();
  const posterRe = /<img[^>]+src=["']([^"']*\/img\/grandes\/([a-z0-9-]+)-1280\.webp)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = posterRe.exec(html)) !== null) {
    try {
      const url = new URL(m[1], pageUrl).toString();
      if (!posters.has(m[2])) posters.set(m[2], { url, at: m.index });
    } catch {}
  }

  // 2. Liens de saison → racines de catalogue.
  const infos = new Map<string, SlugInfo>();
  const order: string[] = [];
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = anchorRe.exec(html)) !== null) {
    let u: URL;
    try {
      u = new URL(m[1], pageUrl);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(u.protocol)) continue;
    // Hôtes anime-sama uniquement (repli + domaine résolu + tout déménagement
    // anime-sama.*) — les liens publicitaires/externes sont ignorés.
    const trusted = new Set(samaTrustedHosts());
    if (!trusted.has(u.host) && !/(^|\.)anime-sama\.[a-z]{2,}$/i.test(u.host)) continue;
    // Liens de SAISON uniquement (la homepage ne pointe que ceux-là).
    const sm = /^\/catalogue\/([a-z0-9-]+)\/(saison\d+|film|oav)\/(vostfr|vf)\/?$/i.exec(u.pathname);
    if (!sm) continue;
    const slug = sm[1].toLowerCase();
    const lang = sm[3].toLowerCase() === "vf" ? "VF" : "VOSTFR";
    let info = infos.get(slug);
    if (!info) {
      info = { origin: u.origin, langs: new Set(), maxSeason: 0, firstAt: m.index };
      infos.set(slug, info);
      order.push(slug);
    }
    info.langs.add(lang);
    const seasonNum = /saison(\d+)/i.exec(sm[2]);
    if (seasonNum) info.maxSeason = Math.max(info.maxSeason, parseInt(seasonNum[1], 10));
  }
  // L'ordre de la page = ordre des affiches d'abord, puis liens restants.
  const finalOrder = [
    ...Array.from(posters.keys()).filter((slug) => infos.has(slug)),
    ...order.filter((slug) => !posters.has(slug)),
  ];

  // 3. Titres <h2> et statuts « Saison N en cours » (positions).
  const h2s: { at: number; text: string }[] = [];
  const h2Re = /<h2[^>]*>([\s\S]*?)<\/h2>/gi;
  while ((m = h2Re.exec(html)) !== null) {
    const text = stripTags(m[1]);
    if (text.length >= 2 && text.length <= 90) h2s.push({ at: m.index, text });
  }
  const statuses: { at: number; text: string }[] = [];
  const statusRe = /Saison\s+\d+\s+en\s+cours/gi;
  while ((m = statusRe.exec(html)) !== null) {
    statuses.push({ at: m.index, text: stripTags(m[0]) });
  }
  const firstAfter = <T extends { at: number }>(list: T[], from: number): T | undefined =>
    list.find((x) => x.at > from);

  // 4. Entrées.
  const entries: TrendEntry[] = [];
  for (const slug of finalOrder) {
    const info = infos.get(slug);
    if (!info) continue;
    const poster = posters.get(slug);
    const title =
      (poster ? firstAfter(h2s, poster.at)?.text : undefined) || slugToTitle(slug);
    const status = poster ? firstAfter(statuses, poster.at)?.text : undefined;
    entries.push({
      title,
      url: `${info.origin}/catalogue/${slug}/`,
      ...(poster ? { posterUrl: poster.url } : {}),
      ...(status ? { status } : {}),
      langs: Array.from(info.langs).sort(),
    });
    if (entries.length >= 120) break;
  }
  return entries;
}

/** Les animés en diffusion (homepage « Saison N en cours ») — [] si indisponible. */
export async function fetchTrending(force = false): Promise<TrendEntry[]> {
  if (!force && trendsCache && Date.now() - trendsCache.at < TRENDS_CACHE_TTL) {
    return trendsCache.entries;
  }
  // MÊME chemin que la recherche (animeSources.ts) : domaine courant résolu
  // via le lanceur. Tentative 1 = cache de résolution (24 h) ; tentative 2 =
  // re-résolution FORCÉE (le site a pu déménager entre-temps).
  for (let attempt = 1; attempt <= 2; attempt++) {
    const origin = await ensureSamaOrigin(attempt > 1);
    const base = `${origin.replace(/\/+$/, "")}/`;
    try {
      const res = await axios.get(base, {
        headers: { "User-Agent": BROWSER_UA },
        timeout: 9000,
        ...animeProxyOptions(),
      });
      if (res.status !== 200) {
        trendsError = `HTTP ${res.status} sur ${base}`;
        console.warn(`[nv] trends : ${trendsError}`);
        continue; // 2ᵉ tentative (re-résolution du domaine)
      }
      const entries = extractPlanningEntries(String(res.data ?? ""), base);
      if (entries.length > 0) {
        trendsCache = { at: Date.now(), entries };
        trendsError = null;
        console.log(`[nv] trends : ${entries.length} animés en diffusion (${base})`);
        return entries;
      }
      // 200 mais page méconnaissable — cause honnête, jamais d'erreur silencieuse.
      trendsError = `page 200 mais 0 entrée (${base} — structure changée ?)`;
      console.warn(`[nv] trends : ${trendsError}`);
    } catch (e: any) {
      trendsError = `${e?.response?.status ?? ""}${e?.response?.status ? " " : ""}${e?.code || e?.message || e} sur ${base}`;
      console.warn(`[nv] trends indisponibles : ${trendsError}`);
    }
  }
  return trendsCache?.entries ?? [];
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
