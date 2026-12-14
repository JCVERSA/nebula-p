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
import { BROWSER_UA as SHARED_BROWSER_UA } from "./http.js";
import { ensureSamaOrigin, isOfficialSamaHost, normalizeSamaOrigin, samaPrimaryOrigin } from "../../src/bot/services/samaOrigin.js";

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

/**
 * 9.33c — domaines OFFICIELS d'anime-sama, tels que listés par le lanceur
 * lui-même (anime-sama.pw, tableau « Statut des domaines », 13/12) :
 * tv (principal), si (redirection), fr, to, org, eu. Le lanceur liste
 * aussi des sites FRAUDULEUX qui usurpent l'identité (anime-sama.com,
 * anime-sama.net, animesama.*, anime-sama1.com…) → REJETÉS ici.
 */
// Liste officielle partagée avec le résolveur (samaOrigin.ts, 9.34) —
// réexportée pour les tests nv.
export { isOfficialSamaHost };

/**
 * 9.33c — pur : origine suivante indiquée par une page « coquille »
 * (200 sans contenu catalogue) : meta refresh, redirection JS, ou lien
 * officiel vers un AUTRE domaine anime-sama. Terrain 17:50 : le repli
 * .to sert exactement ça, le vrai site vit sur le domaine du bouton.
 */
export function extractNextOrigin(html: string, baseUrl: string): string | null {
  const patterns = [
    /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["']?\s*\d+\s*;\s*url=([^"'\s>]+)/i,
    /location\.(?:replace|href|assign)\(\s*["']([^"']+)["']/i,
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m) {
      try {
        const o = normalizeSamaOrigin(new URL(m[1], baseUrl).href);
        if (o) return o;
      } catch {}
    }
  }
  try {
    const pageHost = new URL(baseUrl).host;
    const aRe = /<a\b[^>]*href=["']([^"']+)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = aRe.exec(html)) !== null) {
      try {
        const u = new URL(m[1], baseUrl);
        if (u.host !== pageHost && isOfficialSamaHost(u.host)) return normalizeSamaOrigin(u.href);
      } catch {}
    }
  } catch {}
  return null;
}

/** Pur : forme compacte d'une page reçue (diagnostic honnête, pas de devinette). */
export function pageShape(html: string): string {
  return `${html.length} o · ${(html.match(/<a\b/gi) || []).length} lien(s) · ${(html.match(/<img\b/gi) || []).length} image(s)`;
}

/** Même lanceur que le service partagé (9.19h) : anime-sama.pw. */
const LAUNCHER_URL = "https://anime-sama.pw";

const BROWSER_UA = SHARED_BROWSER_UA; // 9.51 (F3) : constante partagée (http.ts)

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
  const posterRe = /<img[^>]+(?:src|data-src|data-lazy-src)=["']([^"']*\/(?:IMG@)?img\/[a-z]+\/([a-z0-9-]+)-1280\.(?:webp|jpe?g|png))["']/gi;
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
    // Hôtes anime-sama OFFICIELS uniquement (tv/si/fr/to/org/eu — liste du
    // lanceur) : la publicité ET les sites frauduleux listés par le lanceur
    // (anime-sama.com, .net, animesama.*, …) sont ignorés.
    if (!isOfficialSamaHost(u.host)) continue;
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

/**
 * Suit les redirections HTTP d'une origine candidate (le lanceur pointe .si
 * qui 302 vers .tv) et rend l'origine FINALE. Ne jette jamais.
 */
async function probeFinalOrigin(origin: string): Promise<string | null> {
  try {
    const probe = await axios.get(origin, {
      timeout: 8000,
      maxRedirects: 5,
      responseType: "stream",
      headers: { "User-Agent": BROWSER_UA },
      validateStatus: () => true,
      ...animeProxyOptions(),
    });
    const finalUrl = (probe?.request as any)?.res?.responseUrl || origin;
    try {
      (probe?.data as any)?.destroy?.();
    } catch {}
    return normalizeSamaOrigin(finalUrl) || origin;
  } catch {
    return null;
  }
}

/**
 * 9.33c — candidats lus DIRECTEMENT sur le lanceur anime-sama.pw (même
 * lanceur que le service partagé 9.19h). Terrain 17:50 : la page a été
 * refondue (tableau « Statut des domaines ») — l'extraction .btn-primary
 * du service partagé ne trouve plus le bouton et rend le repli .to, qui
 * sert une coquille 200 vide. Ici on relève TOUT lien vers un domaine
 * officiel (le bouton « Accéder à Anime-Sama » → .si) et on suit ses
 * redirections jusqu'au domaine final (.tv). Cap 4 sondes.
 */
async function launcherCandidateOrigins(): Promise<string[]> {
  try {
    const res = await axios.get(LAUNCHER_URL, {
      timeout: 8000,
      headers: { "User-Agent": BROWSER_UA },
      validateStatus: () => true,
      ...animeProxyOptions(),
    });
    const html = String(res.data ?? "");
    const origins: string[] = [];
    for (const m of html.matchAll(/href=["']([^"']+)["']/gi)) {
      if (origins.length >= 4) break;
      let u: URL;
      try {
        u = new URL(m[1], `${LAUNCHER_URL}/`);
      } catch {
        continue;
      }
      if (!isOfficialSamaHost(u.host)) continue;
      const target = (await probeFinalOrigin(u.origin)) ?? u.origin;
      if (!origins.includes(target)) origins.push(target);
    }
    return origins;
  } catch {
    return [];
  }
}

/** Fetch d'une homepage + extraction ; rend aussi la relance « coquille ». */
async function fetchHomeAndExtract(
  origin: string,
): Promise<{ entries: TrendEntry[]; next: string | null }> {
  const base = `${origin.replace(/\/+$/, "")}/`;
  try {
    const res = await axios.get(base, {
      headers: { "User-Agent": BROWSER_UA },
      timeout: 9000,
      maxRedirects: 5,
      validateStatus: () => true,
      ...animeProxyOptions(),
    });
    if (res.status !== 200) {
      trendsError = `HTTP ${res.status} · ${origin}`;
      console.warn(`[nv] trends : ${trendsError}`);
      return { entries: [], next: null };
    }
    const html = String(res.data ?? "");
    const entries = extractPlanningEntries(html, base);
    if (entries.length > 0) {
      trendsError = null;
      console.log(`[nv] trends : ${entries.length} animés en diffusion (${base})`);
      return { entries, next: null };
    }
    const next = extractNextOrigin(html, base);
    trendsError = `page 200 sans entrées · ${pageShape(html)} · ${origin}${next ? ` → essai ${next}` : ""}`;
    console.warn(`[nv] trends : ${trendsError}`);
    return { entries: [], next };
  } catch (e: any) {
    trendsError = `${e?.response?.status ?? ""}${e?.response?.status ? " " : ""}${e?.code || e?.message || e} · ${origin}`;
    console.warn(`[nv] trends indisponibles : ${trendsError}`);
    return { entries: [], next: null };
  }
}

/** Les animés en diffusion (homepage « Saison N en cours ») — [] si indisponible. */
export async function fetchTrending(force = false): Promise<TrendEntry[]> {
  if (!force && trendsCache && Date.now() - trendsCache.at < TRENDS_CACHE_TTL) {
    return trendsCache.entries;
  }
  // 9.35 (owner : « .tv pour TOUT ») : le domaine PRINCIPAL est essayé
  // EN PREMIER et DIRECTEMENT — aucune résolution préalable ne doit
  // ralentir le cas nominal (terrain : la sonde .si ECONNABORTED depuis
  // le VPS gaspillait ~8 s AVANT même d'essayer .tv).
  const primary = samaPrimaryOrigin();
  const primaryGot = await fetchHomeAndExtract(primary);
  if (primaryGot.entries.length > 0) {
    trendsCache = { at: Date.now(), entries: primaryGot.entries };
    return primaryGot.entries;
  }
  if (primaryGot.next) {
    const hop = await fetchHomeAndExtract(primaryGot.next);
    if (hop.entries.length > 0) {
      trendsCache = { at: Date.now(), entries: hop.entries };
      return hop.entries;
    }
  }
  // Secours : résolution partagée PUIS lecture directe du lanceur (bouton
  // + redirections suivies → domaine final). Chaque homepage est extraite ;
  // une coquille 200 est suivie UNE fois vers l'origine qu'elle indique.
  const candidates: string[] = [];
  for (const o of [await ensureSamaOrigin(), ...(await launcherCandidateOrigins())]) {
    const n = normalizeSamaOrigin(o);
    if (n && n !== primary && !candidates.includes(n)) candidates.push(n);
  }
  for (const origin of candidates.slice(0, 2)) {
    const got = await fetchHomeAndExtract(origin);
    if (got.entries.length > 0) {
      trendsCache = { at: Date.now(), entries: got.entries };
      return got.entries;
    }
    if (got.next) {
      const hop = await fetchHomeAndExtract(got.next);
      if (hop.entries.length > 0) {
        trendsCache = { at: Date.now(), entries: hop.entries };
        return hop.entries;
      }
    }
  }
  return trendsCache?.entries ?? [];
}

/** Test hook : reset du cache. */
export function resetTrendsCacheForTests(): void {
  trendsCache = null;
  trendsError = null;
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
