/**
 * ============================================================================
 *  VoirAnime client v2 — voiranime.homes (moteur DLE, decembre 2026)
 * ============================================================================
 *  Terrain 05/12/2026 (sonde CI runs 47586506935 → 47587520590 + VPS owner) :
 *   - voir-anime.to est MORT (domaine dereference le 13/11). Le successeur
 *     fourni par l owner est https://voiranime.homes/ : meme marque, meme
 *     catalogue (verifie cote a cote), mais le moteur a change (WordPress
 *     Madara > DataLife Engine) — d ou cette reecriture.
 *   - DNS + pages repondent 200 depuis le VPS (IPv6 Cloudflare) et depuis
 *     les runners CI ; PAS de challenge Cloudflare sur les pages.
 *   - La page de recherche du site est CASSEE (MySQL FULLTEXT manquant) mais
 *     son endpoint AJAX marche :
 *       POST /engine/ajax/search.php  body: query=<enc>&page=1
 *       -> fragments <div class='search-item' onclick="location.href='/{newsid}-{slug}.html'">
 *          avec .search-title et un poster (tmdb).
 *   - Episodes + lecteurs en UN appel (contrat revele par mangaplayers.js,
 *     confirme en live) :
 *       GET /engine/ajax/manga_episodes_api.php?id={newsid}
 *       -> JSON {"vf":{"1":{"vidzy":"https://vidzy.live/embed-….html",
 *                          "luluvid":"https://lplaygo.com/e/…"}, …},
 *                "vostfr":{…}}
 *     La langue est STRUCTURELLE (cles vf/vostfr), 2 miroirs par episode.
 *   - Hebergeurs : vidzy.live (HLS, notre extracteur le connait en
 *     profondeur - famille XUpload) et luluvid servant lplaygo.com.
 *
 *  Modele : une fiche (newsid) = une saison. La langue n est PAS dans le
 *  slug (plus de suffixes -vf du WordPress) : elle se SONDE via l API
 *  episodes (cache 10 min — le cout est paye une fois par recherche, les
 *  resolutions suivantes sont gratuites). Une fiche mixte VF+VOSTFR est
 *  dedoublee en deux entrees jumelees (VF + VOSTFR) pour que la politique
 *  langue, l ecran organise et la bascule « .a vf » fonctionnent comme
 *  avec l ancien catalogue a entrees jumelees.
 *
 *  Origine surchargeable : NEBULA_VOIRANIME_URL (le site demenage — le .to
 *  l a prouve). Kill-switch : NEBULA_VOIRANIME_DISABLED (cote animeSources).
 */

import axios from "axios";
import * as cheerio from "cheerio";
import { safeAxiosGet } from "../urlSafety.js";
import { animeProxyOptions } from "./scrapingProxy.js";

const VOIRANIME_ORIGIN = process.env.NEBULA_VOIRANIME_URL || "https://voiranime.homes";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const PAGE_TIMEOUT_MS = 12000;
const API_TIMEOUT_MS = 10000;

/** Bornes : la sonde de langue ne depasse jamais 8 fiches par recherche. */
const LANGUAGE_PROBE_LIMIT = 8;
/** Cache des reponses episodes (10 min) : la recherche paye, le reste est gratuit. */
const EPISODES_CACHE_TTL_MS = 10 * 60 * 1000;
const EPISODES_CACHE_MAX = 80;

export interface VoiranimeSearchResult {
  title: string;
  /** Fiche : https://voiranime.homes/{newsid}-{slug}.html */
  url: string;
  /** Slug DLE (« 1499021-black-clover-saison-2-2026 ») ; « ~vostfr » marque le jumeau VOSTFR d une fiche mixte. */
  slug: string;
  isVf: boolean;
  /** Langue structurelle SONDEE via l API episodes (VF / VOSTFR / null au-dela de la borne). */
  language?: "VF" | "VOSTFR" | null;
}

// ---------------------------------------------------------------------------
// Episodes API (source de verite unique)
// ---------------------------------------------------------------------------

/** {vf|vostfr} -> {numero -> {lecteur -> embed}} */
export type VoiranimeEpisodeMap = Record<string, Record<string, string>>;

interface EpisodesCacheEntry {
  at: number;
  map: { vf: VoiranimeEpisodeMap; vostfr: VoiranimeEpisodeMap };
}

const episodesCache = new Map<number, EpisodesCacheEntry>();

/** Tests uniquement : vide le cache des reponses API. */
export function __resetVoiranimeCacheForTests(): void {
  episodesCache.clear();
}

/** newsid d une URL de fiche (« /1499021-….html », « ?newsid=1499021 », ou handle #vaep). */
export function parseVoiranimeNewsId(ficheUrl: string): number | null {
  const s = String(ficheUrl || "");
  let m = s.match(/[?&]newsid=(\d+)/);
  if (m) return parseInt(m[1], 10);
  m = s.match(/\/(\d+)-[^/?#]*\.html/);
  if (m) return parseInt(m[1], 10);
  return null;
}

/** Charge (et cache) la carte des episodes d une fiche. Null si indisponible. */
async function fetchEpisodesMap(newsId: number): Promise<{ vf: VoiranimeEpisodeMap; vostfr: VoiranimeEpisodeMap } | null> {
  const hit = episodesCache.get(newsId);
  if (hit && Date.now() - hit.at < EPISODES_CACHE_TTL_MS) return hit.map;
  await vaPace("episodes");
  try {
    const res = await safeAxiosGet(`${VOIRANIME_ORIGIN}/engine/ajax/manga_episodes_api.php?id=${newsId}`, {
      headers: { "User-Agent": UA, Referer: `${VOIRANIME_ORIGIN}/`, Accept: "application/json, text/plain, */*" },
      timeout: API_TIMEOUT_MS,
      validateStatus: (st) => st === 200,
      ...animeProxyOptions()
    });
    const raw = typeof res.data === "string" ? res.data : JSON.stringify(res.data ?? {});
    const parsed = parseVoiranimeEpisodesApi(raw);
    if (!parsed) return null;
    const entry = { at: Date.now(), map: parsed };
    episodesCache.set(newsId, entry);
    if (episodesCache.size > EPISODES_CACHE_MAX) {
      const oldest = [...episodesCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) episodesCache.delete(oldest[0]);
    }
    lastEpisodesFailure = null;
    return parsed;
  } catch (e: any) {
    // 9.46 : plus JAMAIS d'échec silencieux (terrain : écran collé sans
    // aucune trace). 429 → coupe-circuit ; la cause exacte est loggée ET
    // gardée pour l'écran honnête du bot nv.
    if (isVa429(e)) noteVa429();
    lastEpisodesFailure = String(e?.response?.status ? `HTTP ${e.response.status}` : e?.code || e?.message || e);
    console.warn(`[NOVABOX] voiranime API episodes : ${lastEpisodesFailure} (newsid ${newsId})`);
    return null;
  }
}

/** Pur : JSON brut -> {vf, vostfr} (filte les cartes vides). Exporte pour les tests. */
export function parseVoiranimeEpisodesApi(raw: string): { vf: VoiranimeEpisodeMap; vostfr: VoiranimeEpisodeMap } | null {
  try {
    const j = JSON.parse(raw);
    const pick = (o: unknown): VoiranimeEpisodeMap =>
      o && typeof o === "object"
        ? Object.fromEntries(
            Object.entries(o as Record<string, unknown>)
              .filter(([, v]) => v && typeof v === "object")
              .map(([k, v]) => [k, v as Record<string, string>])
          )
        : {};
    const vf = pick(j?.vf);
    const vostfr = pick(j?.vostfr);
    if (!Object.keys(vf).length && !Object.keys(vostfr).length) return null;
    return { vf, vostfr };
  } catch {
    return null;
  }
}

/** Langues structurelles d une fiche (cache 10 min). Null = API muette. */
export async function voiranimeSeasonLanguages(
  ficheUrl: string
): Promise<{ hasVf: boolean; hasVostfr: boolean } | null> {
  const id = parseVoiranimeNewsId(ficheUrl);
  if (!id) return null;
  const map = await fetchEpisodesMap(id);
  if (!map) return null;
  return { hasVf: Object.keys(map.vf).length > 0, hasVostfr: Object.keys(map.vostfr).length > 0 };
}

// ---------------------------------------------------------------------------
// Search (endpoint AJAX — la page de recherche du site est cassee)
// ---------------------------------------------------------------------------

/** Pur : fragments search-item -> entrees. Exporte pour les tests. */
export function parseVoiranimeSearch(html: string): VoiranimeSearchResult[] {
  const $ = cheerio.load(html || "");
  const out: VoiranimeSearchResult[] = [];
  const seen = new Set<string>();
  $(".search-item").each((_, el) => {
    const onclick = $(el).attr("onclick") || "";
    const m = onclick.match(/location\.href\s*=\s*['"]([^'"]+)['"]/);
    if (!m) return;
    const href = m[1].replace(/&amp;/g, "&");
    const rm = href.match(/^\/?(\d+)-([^/?#'"]+)\.html/);
    if (!rm) return;
    const slug = `${rm[1]}-${rm[2]}`;
    if (seen.has(slug)) return;
    seen.add(slug);
    const title =
      ($(el).find(".search-title").text() || $(el).find("img").attr("alt") || slug).trim();
    out.push({ title, url: `${VOIRANIME_ORIGIN}/${slug}.html`, slug, isVf: false });
  });
  return out;
}

/**
 * 9.46 (terrain 13/12 23:42 : écran « chargement des épisodes… » collé, zéro
 * log, et 3× « recherche voiranime indisponible : 429 » en amont) : le site
 * DLE limite agressivement — la recherche va fait 1 POST + une sonde de
 * langue PAR résultat, et le mode inline tape une recherche PAR frappe.
 * Protection partagée par TOUTES les requêtes DLE :
 *  - pacing : jamais deux requêtes à moins de 350 ms ;
 *  - coupe-circuit : après un 429, échec honnête IMMÉDIAT (jamais de
 *    martèlement — le bloc s'en trouve prolongé sinon) pendant 60 s.
 */
const VA_REQUEST_MIN_SPACING_MS = 350;
const VA_429_BACKOFF_MS = 60_000;
let lastVaRequestAt = 0;
let va429Until = 0;
let lastEpisodesFailure: string | null = null;

interface VaRateLimitError extends Error {
  vaRateLimited?: boolean;
}

async function vaPace(label: string): Promise<void> {
  if (Date.now() < va429Until) {
    const err = new Error(
      `limite de débit du catalogue — nouvel essai dans ${Math.ceil((va429Until - Date.now()) / 1000)} s`
    ) as VaRateLimitError;
    err.vaRateLimited = true;
    throw err;
  }
  void label;
  const wait = Math.max(0, VA_REQUEST_MIN_SPACING_MS - (Date.now() - lastVaRequestAt));
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastVaRequestAt = Date.now();
}

function noteVa429(): void {
  va429Until = Math.max(va429Until, Date.now() + VA_429_BACKOFF_MS);
}

function isVa429(e: unknown): boolean {
  return Boolean((e as { response?: { status?: number } })?.response?.status === 429);
}

/** 9.46 : cause exacte du dernier échec de l API episodes (écran honnête nv). */
export function lastVoiranimeEpisodesFailure(): string | null {
  return lastEpisodesFailure;
}

/** 9.46 : harnais — reset du pacing/coupe-circuit/échec entre les tests. */
export function __resetVoiranimeRateLimitForTests(): void {
  lastVaRequestAt = 0;
  va429Until = 0;
  lastEpisodesFailure = null;
}

async function postSearch(query: string): Promise<string> {
  await vaPace("search");
  const body = new URLSearchParams();
  body.append("query", query);
  body.append("page", "1");
  const res = await axios.post(`${VOIRANIME_ORIGIN}/engine/ajax/search.php`, body, {
    headers: {
      "User-Agent": UA,
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Requested-With": "XMLHttpRequest",
      Referer: `${VOIRANIME_ORIGIN}/`,
      Origin: VOIRANIME_ORIGIN
    },
    timeout: PAGE_TIMEOUT_MS,
    ...animeProxyOptions()
  });
  return typeof res.data === "string" ? res.data : "";
}

/**
 * Recherche + sonde de langue : une fiche VF-only -> entree VF ; VOSTFR-only
 * -> entree VOSTFR ; mixte -> deux entrees jumelees (VF + VOSTFR, slug
 * « ~vostfr » pour le jumeau). Les fiches au-dela de LANGUAGE_PROBE_LIMIT
 * partent sans langue (jamais perdues, juste non etiquetees).
 */
async function searchWithLanguages(query: string): Promise<Array<VoiranimeSearchResult & { language: "VF" | "VOSTFR" | null }>> {
  const html = await postSearch(query);
  const items = parseVoiranimeSearch(html);
  if (!items.length) return [];
  const out: Array<VoiranimeSearchResult & { language: "VF" | "VOSTFR" | null }> = [];
  const probeSlice = items.slice(0, LANGUAGE_PROBE_LIMIT);
  const probed = await Promise.all(
    probeSlice.map(async (it) => ({ it, langs: await voiranimeSeasonLanguages(it.url) }))
  );
  const langBySlug = new Map(probed.map((p) => [p.it.slug, p.langs]));
  for (const it of items) {
    const langs = langBySlug.get(it.slug) || null;
    if (!langs) {
      out.push({ ...it, language: null });
      continue;
    }
    if (langs.hasVf) out.push({ ...it, isVf: true, language: "VF" });
    // Jumeau VOSTFR (suffixe seulement si la fiche porte AUSSI du VF —
    // sinon le slug nu suffit, il n y a pas d ambiguite).
    if (langs.hasVostfr) {
      out.push(
        langs.hasVf
          ? { ...it, slug: `${it.slug}~vostfr`, isVf: false, language: "VOSTFR" }
          : { ...it, isVf: false, language: "VOSTFR" }
      );
    }
  }
  return out;
}

/**
 * Recherche publique. Semantique WordPress heritee : [] quand le catalogue
 * n a rien (l appelant gere les variantes de requete et l affichage honnete).
 */
export async function voiranimeSearch(query: string): Promise<VoiranimeSearchResult[]> {
  try {
    return await searchWithLanguages(query);
  } catch (e) {
    console.log(`[NOVABOX] recherche voiranime indisponible : ${e instanceof Error ? e.message : e}`);
    // 9.46 : une limite de débit n'est PAS « aucun résultat » — l'erreur
    // remonte honnêtement (l'appelant affiche la cause) au lieu d'un
    // faux « 0 titre » pendant que le site nous bloque.
    if ((e as VaRateLimitError)?.vaRateLimited || isVa429(e)) {
      if (isVa429(e)) noteVa429();
      throw e;
    }
    return [];
  }
}

/** Pur : base/season d un slug DLE (ignore le marqueur ~vostfr). */
export function voiranimeSlugFamily(slug: string): {
  base: string;
  season: number | null;
  language: "VF" | "VOSTFR" | null;
} {
  const s = (slug || "")
    .toLowerCase()
    .replace(/~vostfr$/, "")
    .replace(/^\/?(\d+)-/, "")
    .replace(/\.html$/, "");
  let language: "VF" | "VOSTFR" | null = null;
  if (/~vostfr$/.test((slug || "").toLowerCase())) language = "VOSTFR";
  let season: number | null = null;
  const m = s.match(/-saison-(\d+)(?:-|$)/) || s.match(/-s(\d+)(?:-|$)/);
  if (m) season = parseInt(m[1], 10);
  const base = s.replace(/-saison-\d+/, "").replace(/-\d{4}$/, "");
  return { base, season, language };
}

/**
 * 9.18ppp heritee : la recherche peut rater des saisons d une franchise —
 * des qu une famille est trouvee, on RECHERCHE LE TITRE DE BASE (le titre
 * matche le titre). DLE : fusion dedupliquee par url, echec reseau = liste
 * inchangee.
 */
export async function completeVoiranimeFranchises(
  results: VoiranimeSearchResult[]
): Promise<VoiranimeSearchResult[]> {
  if (!results.length) return results;
  const families = new Map<string, VoiranimeSearchResult[]>();
  for (const r of results) {
    if (!r.slug) continue;
    const base = voiranimeSlugFamily(r.slug).base;
    if (!base) continue;
    const list = families.get(base);
    if (list) list.push(r);
    else families.set(base, [r]);
  }
  const seen = new Set(results.map((r) => `${r.slug}|${r.url}`));
  const additions = await Promise.all(
    Array.from(families.entries())
      .slice(0, 3)
      .map(async ([base, members]) => {
        try {
          const title = members
            .map((m) => m.title.replace(/\s*\(\d{4}\)\s*$/, "").trim())
            .map((t) => t.replace(/\s*[-–]\s*saison\s*\d+\s*$/i, "").trim())
            .filter((t) => t.length >= 3)
            .sort((a, b) => a.length - b.length)[0];
          if (!title) return [] as VoiranimeSearchResult[];
          // La langue sondee fait partie du contrat public : elle est
          // conservee (animeSources en depend pour language/subtitle).
          const fresh = (await searchWithLanguages(title))
            .filter((f) => {
              const key = `${f.slug}|${f.url}`;
              if (seen.has(key)) return false;
              const fb = voiranimeSlugFamily(f.slug).base;
              return fb === base || fb.startsWith(`${base}-`);
            });
          for (const f of fresh) seen.add(`${f.slug}|${f.url}`);
          if (fresh.length) {
            console.log(
              `[NOVABOX] complétion « ${title} » : +${fresh.length} entrée(s) — saisons retrouvées via le titre de la franchise`
            );
          }
          return fresh;
        } catch {
          return [] as VoiranimeSearchResult[]; // une famille en échec ne bloque jamais
        }
      })
  );
  const flat = additions.flat().slice(0, 40 - results.length);
  return flat.length ? [...results, ...flat] : results;
}

// ---------------------------------------------------------------------------
// Episodes + lecteurs (l API sert TOUT en un appel)
// ---------------------------------------------------------------------------

export interface VoiranimeEpisode {
  n: number; // numero d episode (1-based ; 0 = sans numero)
  url: string; // handle : {fiche}#vaep={vf|vostfr}:{n}
  label: string; // « Épisode N »
}

const LANG_KEYS = ["vf", "vostfr"] as const;
type LangKey = (typeof LANG_KEYS)[number];

/** Pur : carte JSON -> liste positionnelle triee. */
export function voiranimeEpisodesFromMap(
  map: VoiranimeEpisodeMap,
  ficheUrl: string,
  langKey: string
): VoiranimeEpisode[] {
  const nums = Object.keys(map)
    .map((k) => parseInt(k, 10))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);
  return nums.map((n) => ({
    n,
    url: `${ficheUrl}#vaep=${langKey}:${n}`,
    label: `Épisode ${n}`
  }));
}

function handleOf(url: string): { newsId: number; lang: LangKey; n: number } | null {
  const m = String(url || "").match(/#vaep=(vf|vostfr):(\d+)$/);
  if (!m) return null;
  const newsId = parseVoiranimeNewsId(url);
  if (!newsId) return null;
  return { newsId, lang: m[1] as LangKey, n: parseInt(m[2], 10) };
}

/**
 * Episodes d une saison dans la langue demandee (repli : l autre langue si
 * la carte demandee est vide — honnete, la langue reellement servie est
 * visible via l appelant). Le resultat est MIS EN CACHE cote episodes API.
 */
export async function voiranimeEpisodes(
  animeUrl: string,
  lang?: string | null
): Promise<VoiranimeEpisode[]> {
  const newsId = parseVoiranimeNewsId(animeUrl);
  if (!newsId) return [];
  const map = await fetchEpisodesMap(newsId);
  if (!map) return [];
  const wantLang = String(lang || "").trim().toUpperCase();
  const want: LangKey =
    wantLang === "VOSTFR"
      ? "vostfr"
      : wantLang === "VF"
        ? "vf"
        : Object.keys(map.vf).length
          ? "vf"
          : "vostfr";
  const chosen = Object.keys(map[want]).length ? map[want] : Object.keys(map.vf).length ? map.vf : map.vostfr;
  const langKey: LangKey = chosen === map.vf ? "vf" : "vostfr";
  // Le handle s appuie sur l URL fiche passe par l appelant (son newsid
  // est deja la source de verite de cette resolution).
  const base = String(animeUrl || "").split("#")[0];
  return voiranimeEpisodesFromMap(chosen, base, langKey);
}

/** Preference d hebergeur : vidzy d abord (HLS, le plus rapide et le mieux supporte par l extracteur). */
const PLAYER_PREFERENCE = ["vidzy", "luluvid", "lplaygo", "luluvdo", "lulustream", "filemoon", "uqload", "sibnet"];

function rankPlayer(host: string): number {
  const h = (host || "").toLowerCase();
  const i = PLAYER_PREFERENCE.findIndex((p) => h.includes(p));
  return i === -1 ? PLAYER_PREFERENCE.length : i;
}

/** Tous les miroirs d un episode (ordre de preference), depuis le handle. */
export async function voiranimeEpisodeMirrors(episodeUrl: string): Promise<string[]> {
  const h = handleOf(episodeUrl);
  if (!h) return [];
  const map = await fetchEpisodesMap(h.newsId);
  if (!map) return [];
  const ep = map[h.lang][String(h.n)];
  if (!ep) return [];
  return Object.entries(ep)
    .sort((a, b) => rankPlayer(a[0]) - rankPlayer(b[0]) || a[0].localeCompare(b[0]))
    .map(([, url]) => url)
    .filter(Boolean);
}

/** Le meilleur miroir d un episode (contrat historique : 1 URL ou null). */
export async function voiranimeEpisodePlayer(episodeUrl: string): Promise<string | null> {
  const mirrors = await voiranimeEpisodeMirrors(episodeUrl);
  return mirrors[0] ?? null;
}

// ---------------------------------------------------------------------------
// Season resolution + organisation d ecran (semantique DLE)
// ---------------------------------------------------------------------------

/** True when a slug/href identified a VF entry (WordPress) — DLE : plus de suffixe, toujours faux. */
export function isVoiranimeVfSlug(_slugOrUrl: string): boolean {
  return false;
}

const FILM_SLUG_RE = /(^|[-_])(film|movie|oav)([-_]|$)/i;

/**
 * Terrain 05/12 : les FILMS DLE portent -saison-1-<annee> dans leur slug
 * (« l-ep-e-de-lempereur-mage-saison-1-2023 ») SANS jamais « Saison » dans
 * le titre, tandis que les series ont « - Saison N » litteral au titre.
 * Un slug -saison-N avec un titre muet = contenu autonome (film).
 */
function isVoiranimeFilmEntry(slug: string, title: string): boolean {
  if (FILM_SLUG_RE.test(slug || "")) return true;
  if (/\b(film|movie|oav)\b/i.test(title || "")) return true;
  if (!/saison\s*\d+/i.test(title || "")) {
    return /-saison-\d+-\d{4}/.test((slug || "").replace(/~vostfr$/, ""));
  }
  return false;
}

/**
 * Choisi l entree de la saison demandee. DLE : le marqueur de saison est
 * « -saison-N » dans le slug ou « Saison N » dans le titre (l annee finale
 * du slug n est PAS un numero de saison). Repli : la premiere entree (s1).
 */
export function resolveVoiranimeSeason(
  asEntries: Array<{ title: string; slug: string; url: string; isVf?: boolean }>,
  targetSeasonNum: number
): { title: string; slug: string; url: string; isVf?: boolean } | null {
  if (!asEntries || !asEntries.length) return null;
  const seasonOf = (e: { slug: string; title: string }): number | null => {
    // Terrain 05/12 : les TITRES des series portent « - Saison N » litteral
    // (« Black Clover - Saison 2 ») ; les FILMS portent parfois -saison-1
    // dans le slug (« l-ep-e-de-lempereur-mage-saison-1-2023 ») sans
    // jamais « Saison » dans le titre. Le titre est donc le signal le
    // plus fiable, le slug le second.
    let m = (e.title || "").match(/saison\s*(\d+)/i);
    if (m) return parseInt(m[1], 10);
    const slug = (e.slug || "").replace(/~vostfr$/, "");
    m = slug.match(/-saison-(\d+)(?:-|$)/);
    if (m) return parseInt(m[1], 10);
    return null;
  };
  const titleSaysSeason = (e: { title: string }) => /saison\s*\d+/i.test(e.title || "");
  const nonFilm = asEntries.filter((e) => !isVoiranimeFilmEntry(e.slug, e.title));
  // Series (titre « Saison N ») avant le reste — un film au slug
  // -saison-1 ne doit jamais voler la place de la serie.
  const series = nonFilm.filter(titleSaysSeason);
  const pool = (series.length ? series : nonFilm.length ? nonFilm : asEntries).slice();
  const exact = pool.find((e) => seasonOf(e) === targetSeasonNum);
  if (exact) return exact;
  if (targetSeasonNum === 1) {
    const unmarked = pool.find((e) => seasonOf(e) === null);
    if (unmarked) return unmarked;
  }
  return pool[0] ?? null;
}

export interface OrganizedVfEntry {
  result: VoiranimeSearchResult;
  /** Saison déduite (null pour les films/OAV). */
  season: number | null;
  isFilm: boolean;
  baseTitle: string;
  /** Étiquette prête pour la liste : « Black Clover — Saison 2 ». */
  label: string;
}

/**
 * Regroupe et étiquette les entrées : par franchise (ordre d apparition),
 * saisons croissantes puis films. DLE : une entree par saison et langue ;
 * le marqueur « -saison-N » du slug fait foi, l annee finale est depouillee.
 */
export function organizeVfSelection(entries: VoiranimeSearchResult[]): OrganizedVfEntry[] {
  const analyzed: OrganizedVfEntry[] = entries.map((e) => {
    const fam = voiranimeSlugFamily(e.slug);
    const bareTitle = (e.title || e.slug).replace(/\s*\(\d{4}\)\s*$/, "").trim();
    // DLE : « - Saison N » vit dans le TITRE ; le slug porte aussi
    // -saison-N (films compris — d ou le detecteur isVoiranimeFilmEntry).
    const titleSeason = bareTitle.match(/saison\s*(\d+)/i);
    const season = fam.season ?? (titleSeason ? parseInt(titleSeason[1], 10) : null);
    const baseTitle = bareTitle.replace(/\s*[-–]?\s*saison\s*\d+\s*$/i, "").trim();
    const isFilm = isVoiranimeFilmEntry(e.slug, e.title);
    const label = isFilm
      ? `${baseTitle} — Film`
      : season
        ? `${baseTitle} — Saison ${season}`
        : baseTitle;
    return { result: e, season, isFilm, baseTitle, label };
  });
  const order = new Map<string, number>();
  for (const a of analyzed) {
    if (!order.has(a.baseTitle)) order.set(a.baseTitle, order.size);
  }
  const filmGroup = (base: string): boolean =>
    analyzed.filter((a) => a.baseTitle === base).every((a) => a.isFilm);
  return [...analyzed]
    .sort((a, b) => {
      // Les groupes serie d abord, les groupes film en fin (comme
      // l ancien ecran WordPress) ; dans un groupe, saisons croissantes.
      const fa = filmGroup(a.baseTitle) ? 1 : 0;
      const fb = filmGroup(b.baseTitle) ? 1 : 0;
      if (fa !== fb) return fa - fb;
      const ga = order.get(a.baseTitle) ?? 0;
      const gb = order.get(b.baseTitle) ?? 0;
      if (ga !== gb) return ga - gb;
      if (a.isFilm !== b.isFilm) return a.isFilm ? 1 : -1;
      return (a.season ?? 99) - (b.season ?? 99) || a.label.localeCompare(b.label);
    });
}
