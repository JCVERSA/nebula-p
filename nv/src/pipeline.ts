import axios from "axios";
import path from "path";
import fs from "fs";
import { searchAnimeBySource, samaSubPathLanguage, type SourceSearchResult, type AnimeSourceId } from "../../src/bot/services/animeSources.js";
import { parseSamaSeasonRefs, resolveSamaLienRefs } from "../../src/bot/services/samaEpisodes.js";
import { downloadWithAllMirrorsFallback } from "../../src/bot/services/animeStreamExtractor.js";
import { animeProxyOptions } from "../../src/bot/services/scrapingProxy.js";
import { nvDownloadsDir } from "./paths.js";

/**
 * nv — pipeline anime : COLLE au-dessus des services NOVABOX ÉPROUVÉS de
 * Nebula (services feuilles uniquement, zéro import du moteur WhatsApp).
 * Les ~100 lignes d'orchestration pures (panneauAnime, sonde de langue,
 * enrichissement, nommage des fichiers) sont portées d'après le code
 * terrain de commands/novobox.ts — mêmes regex, mêmes comportements.
 */

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; 64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const SAMA_LANGUAGE_PROBE_CAP = 10;

export interface NvSeason {
  name: string;
  subPath: string;
  url: string;
  language: "VF" | "VOSTFR" | null;
}

/** Recherche mono-source (défaut anime-sama) avec retry 403/503 comme Nebula. */
export async function searchAnime(query: string, source: AnimeSourceId = "as"): Promise<SourceSearchResult[]> {
  try {
    return await searchAnimeBySource(query, source);
  } catch (err: any) {
    const status = err?.response?.status;
    if (status !== 403 && status !== 503) throw err;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return await searchAnimeBySource(query, source);
  }
}

/** panneauAnime("Saison 1", "saison1/vostfr") → saisons (portage exact). */
export function parseSeasonsFromHtml(animeUrl: string, html: string): NvSeason[] {
  const seasons: NvSeason[] = [];
  const regex = /panneauAnime\s*\(\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    const name = match[1];
    const subPath = match[2];
    if (name.toLowerCase() === "nom" || subPath.toLowerCase() === "url") continue;
    const baseUrl = animeUrl.endsWith("/") ? animeUrl : animeUrl + "/";
    seasons.push({ name, subPath, url: baseUrl + subPath + "/", language: samaSubPathLanguage(subPath) });
  }
  return seasons;
}

/** Page anime → saisons (anime-sama). */
export async function fetchSeasons(animeUrl: string): Promise<NvSeason[]> {
  const res = await axios.get(animeUrl, { headers: { "User-Agent": UA }, timeout: 8000, ...animeProxyOptions() });
  return parseSeasonsFromHtml(animeUrl, String(res.data ?? ""));
}

/** Sous-chemin frère pour la langue demandée (portage exact de 9.23). */
export function samaSiblingLanguageSubPath(subPath: string, wantLang: "VF" | "VOSTFR"): string | null {
  const want = wantLang === "VF" ? "vf" : "vostfr";
  const parts = String(subPath || "").split("/").filter(Boolean);
  if (parts.length === 0) return null;
  const last = parts[parts.length - 1].toLowerCase();
  if (last === want) return null;
  if (last === "vf" || last === "vostfr" || last === "vost") {
    parts[parts.length - 1] = want;
    return parts.join("/");
  }
  return parts.join("/") + "/" + want;
}

/** Signature d'une page saison VIVANTE (portage exact). */
export function samaSeasonPageLooksReal(html: string): boolean {
  const h = String(html || "");
  if (!h) return false;
  if (/Page introuvable/i.test(h)) return false;
  return /lien:|epsJeton|panneauAnime/i.test(h);
}

async function probeSeasonPage(url: string): Promise<boolean> {
  try {
    const res = await axios.get(url, { headers: { "User-Agent": UA }, timeout: 8000, ...animeProxyOptions() });
    if (res.status !== 200) return false;
    return samaSeasonPageLooksReal(String(res.data ?? ""));
  } catch {
    return false;
  }
}

/**
 * Sonde de langue frère (9.23 porté) : si la langue demandée est absente du
 * panneau, sonde les sous-chemins frères et ajoute les saisons qui existent.
 * Zéro requête quand la langue est déjà listée.
 */
export async function enrichSamaSeasons(
  seasons: NvSeason[],
  wantLang: "VF" | "VOSTFR",
  opts: { firstHit?: boolean } = {},
): Promise<NvSeason[]> {
  if (seasons.some((s) => s.language === wantLang)) return seasons;
  const out = [...seasons];
  const known = new Set(seasons.map((s) => s.subPath));
  let probes = 0;
  for (const s of seasons) {
    if (probes >= SAMA_LANGUAGE_PROBE_CAP) break;
    const sibling = samaSiblingLanguageSubPath(s.subPath, wantLang);
    if (!sibling || known.has(sibling)) continue;
    known.add(sibling);
    probes++;
    const base = s.url.slice(0, s.url.length - s.subPath.length - 1);
    const siblingUrl = `${base.endsWith("/") ? base : base + "/"}${sibling}/`;
    if (await probeSeasonPage(siblingUrl)) {
      out.push({ name: s.name, subPath: sibling, url: siblingUrl, language: wantLang });
      // Sonde rapide (auto-sélection de la langue par défaut) : premier hit
      // suffit — on arrête là les requêtes.
      if (opts.firstHit) break;
    }
  }
  return out;
}

/** Page saison → players par liste (voie samaEpisodes — celle du terrain). */
export async function fetchEpisodeLists(seasonUrl: string): Promise<Record<number, string[]>> {
  const res = await axios.get(seasonUrl, { headers: { "User-Agent": UA }, timeout: 10_000, ...animeProxyOptions() });
  const refs = parseSamaSeasonRefs(String(res.data ?? ""));
  if (!refs) throw new Error("page saison illisible (pas de jeton epsJeton)");
  const lists = await resolveSamaLienRefs(seasonUrl, refs);
  return lists;
}

/** Mirrors d'un épisode N : players de toutes les listes (position = épisode). */
export function mirrorsForEpisode(lists: Record<number, string[]>, episode: number): string[] {
  const mirrors: string[] = [];
  for (const key of Object.keys(lists).sort((a, b) => Number(a) - Number(b))) {
    const arr = lists[Number(key)];
    const url = arr?.[episode - 1];
    if (url) mirrors.push(url);
  }
  return mirrors;
}

/**
 * Tiroirs de miroirs par langue — PORTAGE EXACT de novobox.ts (audit 8.3,
 * testé côté Nebula par tests/quickLanguageAndQuality.test.ts) : listes de la
 * langue demandée d'abord (primary), les autres ensuite (secondary). Sama
 * n'étiquette pas ses listes → tout est primary (comportement identique au
 * bot WhatsApp sur ce catalogue).
 */
export interface MirrorListLabel {
  host: string;
  language: string;
}

export function splitMirrorsByLanguage(
  episodes: Record<number, string[]> | undefined,
  labels: Record<number, MirrorListLabel> | undefined,
  epIndex: number,
  language: string,
): { primary: string[]; secondary: string[] } {
  const primary: string[] = [];
  const secondary: string[] = [];
  const wantVf = (language || "").toUpperCase() === "VF";
  const hasLabels = !!labels && Object.keys(labels).length > 0;
  for (const listId of Object.keys(episodes || {}).map(Number).sort((a, b) => a - b)) {
    const url = episodes?.[listId]?.[epIndex];
    if (!url) continue;
    const listIsVf = hasLabels ? /\bvf\b/i.test(labels?.[listId]?.language || "") : false;
    const bucket = listIsVf === wantVf || !hasLabels ? primary : secondary;
    if (!bucket.includes(url)) bucket.push(url);
  }
  if (primary.length === 0) return { primary: secondary, secondary: [] };
  return { primary, secondary };
}

export function sanitizeFilename(name: string): string {
  return String(name || "anime")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
}

export function buildEpisodeFilename(anime: string, lang: string, res: string, season: string, episode: number): string {
  return `${sanitizeFilename(anime)}_${lang}_${res}_${season}_E${String(episode).padStart(2, "0")}.mp4`;
}

export interface NvDownloadResult {
  ok: boolean;
  filePath: string;
  hostName: string;
  sizeBytes: number;
}

/**
 * Téléchargement — EXACTEMENT le batch novobox (9.18hhhh) : deux tiroirs
 * (langue demandée puis autre langue), chacun via downloadWithAllMirrorsFallback
 * (miroirs, qualité, chemin, 240 000 ms, progression), succès = fichier
 * existant > 1000 octets. Zéro orchestration maison.
 */
export async function downloadEpisode(
  lists: Record<number, string[]>,
  episode: number,
  lang: string,
  filename: string,
  quality: string,
  onProgress: (percent: number, bytesDone?: number) => void,
): Promise<NvDownloadResult> {
  fs.mkdirSync(nvDownloadsDir(), { recursive: true });
  const filePath = path.join(nvDownloadsDir(), sanitizeFilename(filename));
  const { primary, secondary } = splitMirrorsByLanguage(lists, undefined, episode - 1, lang);
  let hostName = "";
  for (const tier of [primary, secondary]) {
    if (tier.length === 0) continue;
    try {
      const result = await downloadWithAllMirrorsFallback(tier, quality, filePath, 240_000, onProgress);
      let sizeBytes = 0;
      try {
        sizeBytes = fs.statSync(filePath).size;
      } catch {}
      if (result.success && fs.existsSync(filePath) && sizeBytes > 1000) {
        return { ok: true, filePath, hostName: result.hostName, sizeBytes };
      }
      hostName = result.hostName;
    } catch {}
  }
  let sizeBytes = 0;
  try {
    sizeBytes = fs.statSync(filePath).size;
  } catch {}
  return { ok: false, filePath, hostName, sizeBytes };
}
