/**
 * nv — personal.ts : favoris et historique personnels (9.32, phases 3/5/6).
 *
 * Deux fichiers persistants dans nv/data/ (git-ignorés, survivent aux
 * redémarrages), associés à l'utilisateur Telegram (chatId) :
 *   - favorites.json : ⭐ favoris — INDEPENDANTS de la Watchlist (qui suit
 *     les nouveaux épisodes) ;
 *   - history.json : recherches récentes, animés consultés, téléchargements
 *     terminés — bornés (rien d'infini).
 *
 * Fonctions PURES pour la logique (filtrage, pagination) + E/S défensives :
 * un fichier corrompu → liste vide, jamais de crash du bot.
 * Aucune donnée inventée : on ne stocke que des FAITS observés (titre, URL,
 * affiche connue, langue sélectionnée au moment de l'ajout, date).
 */

import fs from "fs";
import path from "path";
import { nvDataDir } from "./paths.js";

export interface FavoriteEntry {
  chatId: number;
  key: string;
  title: string;
  url: string;
  posterUrl?: string | null;
  /** Langue sélectionnée au moment de l'ajout (fait observé, pas une promesse). */
  lang?: "VF" | "VOSTFR";
  /** Format dérivé du nom de saison à l'ajout (film/oav) — sinon saison. */
  format?: "saison" | "film" | "oav";
  addedAt: number;
}

export interface HistoryEpisodeRef {
  /** Numéro d'épisode dans la saison du lot. */
  ep: number;
  /** Token du coffre (tempDownloadManager) — la clé, pas l'URL complète. */
  token: string;
  filename: string;
  sizeMB: number;
  /** Expiration constatée à la livraison (le coffre reste la vérité). */
  expiresAt: number;
}

/**
 * 9.50 (Fast Track — liens individuels en Historique) : un lot terminé peut
 * désormais porter ses RÉFÉRENCES d'épisodes (tokens du coffre) + le lien
 * vers sa page de lot. TOUS les champs sont optionnels : les entrées
 * anciennes restent valides et affichées (liens marqués indisponibles,
 * jamais fabriqués).
 */
export interface HistoryDownloadEntry {
  title: string;
  season: string;
  lang: string;
  quality: string;
  episodes: number;
  at: number;
  /** Propriétaire (nouvelles entrées) — les anciennes n'en ont pas. */
  chatId?: number;
  /** Identifiant de la page de lot (batchpages), si créée. */
  batchId?: string;
  /** Références des épisodes livrés (tokens coffre — pas de fichier copié). */
  eps?: HistoryEpisodeRef[];
  /** Épisodes échoués du lot (affichés comme indisponibles). */
  failedEps?: number[];
}

export interface HistoryData {
  searches: { q: string; at: number; chatId?: number }[];
  views: { chatId: number; title: string; url: string; posterUrl?: string | null; at: number }[];
  downloads: HistoryDownloadEntry[];
}

export type HistoryTab = "search" | "view" | "dl";

const SEARCHES_CAP = 15;
const VIEWS_CAP = 20;
const DOWNLOADS_CAP = 20;
export const FAVORITES_PER_PAGE = 6;

function favoritesFile(): string {
  return path.join(nvDataDir(), "favorites.json");
}
function historyFile(): string {
  return path.join(nvDataDir(), "history.json");
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, data: unknown): void {
  try {
    fs.mkdirSync(nvDataDir(), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  } catch (e: any) {
    console.warn(`[nv] persistance personnelle impossible : ${e?.message || e}`);
  }
}

// ─── Favoris ────────────────────────────────────────────────────────────────

export function favKey(url: string): string {
  return String(url || "").replace(/\/+$/, "");
}

export function listFavorites(chatId: number): FavoriteEntry[] {
  const all = readJson<FavoriteEntry[]>(favoritesFile(), []);
  return all.filter((e) => e && e.chatId === chatId);
}

export function findFavorite(chatId: number, url: string): FavoriteEntry | undefined {
  const key = favKey(url);
  return listFavorites(chatId).find((e) => e.key === key);
}

/** Ajout dédoublonné par URL (retourne false si déjà favori). */
export function addFavorite(entry: Omit<FavoriteEntry, "key" | "addedAt">): { added: boolean } {
  const all = readJson<FavoriteEntry[]>(favoritesFile(), []);
  const key = favKey(entry.url);
  if (all.some((e) => e.chatId === entry.chatId && e.key === key)) return { added: false };
  all.push({ ...entry, key, addedAt: Date.now() });
  writeJson(favoritesFile(), all);
  return { added: true };
}

export function removeFavorite(chatId: number, url: string): boolean {
  const all = readJson<FavoriteEntry[]>(favoritesFile(), []);
  const key = favKey(url);
  const next = all.filter((e) => !(e.chatId === chatId && e.key === key));
  if (next.length === all.length) return false;
  writeJson(favoritesFile(), next);
  return true;
}

// ─── Historique ─────────────────────────────────────────────────────────────

function emptyHistory(): HistoryData {
  return { searches: [], views: [], downloads: [] };
}

export function listHistory(): HistoryData {
  const data = readJson<HistoryData>(historyFile(), emptyHistory());
  return {
    searches: Array.isArray(data.searches) ? data.searches : [],
    views: Array.isArray(data.views) ? data.views : [],
    downloads: Array.isArray(data.downloads) ? data.downloads : [],
  };
}

export function recordSearch(q: string, chatId?: number): void {
  const data = listHistory();
  data.searches = [{ q: String(q || "").slice(0, 80), at: Date.now(), ...(chatId != null ? { chatId: Number(chatId) } : {}) }, ...data.searches.filter((s) => s.q !== q)].slice(0, SEARCHES_CAP);
  writeJson(historyFile(), data);
}

export function recordView(view: { chatId: number; title: string; url: string; posterUrl?: string | null }): void {
  const data = listHistory();
  data.views = [{ ...view, at: Date.now() }, ...data.views.filter((v) => v.url !== view.url)].slice(0, VIEWS_CAP);
  writeJson(historyFile(), data);
}

export function recordDownload(dl: HistoryData["downloads"][number]): void {
  const data = listHistory();
  data.downloads = [{ ...dl, at: Date.now() }, ...data.downloads].slice(0, DOWNLOADS_CAP);
  writeJson(historyFile(), data);
}

/**
 * 9.50 : téléchargements d'un chat — SCOPAGE propriétaire côté serveur (une
 * entrée d'un autre chat n'est JAMAIS retournée, deviner un index ne suffit
 * pas). Les entrées ANCiENNES (sans chatId) restent visibles : le bot nv est
 * privé (NV_OWNER_ID unique) donc elles appartiennent de facto à l'owner.
 */
export function listDownloadHistory(chatId: number): HistoryDownloadEntry[] {
  return listHistory().downloads.filter((e) => e.chatId == null || Number(e.chatId) === Number(chatId));
}

/**
 * 9.53 (multi-utilisateurs) : consultations d'un chat — les VUES anciennes
 * (sans chatId) restent visibles (propriétaire historique, même back-compat
 * que listDownloadHistory). Pur, testé.
 */
export function viewsOf(chatId: number): HistoryData["views"] {
  return listHistory().views.filter((v) => v.chatId == null || Number(v.chatId) === Number(chatId));
}

/** 9.53 : recherches d'un chat (même back-compat que viewsOf). Pur. */
export function searchesOf(chatId: number): HistoryData["searches"] {
  return listHistory().searches.filter((s) => s.chatId == null || Number(s.chatId) === Number(chatId));
}

/** 9.53 : favoris d'un utilisateur — pour la fiche admin (comptage). */
export function countFavoritesOf(chatId: number): number {
  const all = readJson<FavoriteEntry[]>(favoritesFile(), []);
  return all.filter((e) => e && Number(e.chatId) === Number(chatId)).length;
}

/** 9.53 : suppression des favoris d'UN utilisateur (effacement de données). */
export function removeFavoritesOf(chatId: number): number {
  const all = readJson<FavoriteEntry[]>(favoritesFile(), []);
  const next = all.filter((e) => !(Number(e?.chatId) === Number(chatId)));
  if (next.length === all.length) return 0;
  writeJson(favoritesFile(), next);
  return all.length - next.length;
}

/**
 * 9.53 : effacement de l'historique d'UN utilisateur — uniquement les
 * entrées qui lui sont ATTRIBUÉES (chatId) ; les entrées anciennes sans
 * attribution (pré-9.53) appartiennent au propriétaire historique et ne
 * sont JAMAIS touchées par l'effacement d'un autre compte.
 */
export function wipeHistoryOf(chatId: number): { views: number; searches: number; downloads: number } {
  const data = listHistory();
  const viewsBefore = data.views.length;
  const searchesBefore = data.searches.length;
  const downloadsBefore = data.downloads.length;
  data.views = data.views.filter((v) => Number(v.chatId) !== Number(chatId));
  data.searches = data.searches.filter((s) => !(s.chatId != null && Number(s.chatId) === Number(chatId)));
  data.downloads = data.downloads.filter((d) => Number(d.chatId) !== Number(chatId));
  writeJson(
    historyFile(),
    data,
  );
  return {
    views: viewsBefore - data.views.length,
    searches: searchesBefore - data.searches.length,
    downloads: downloadsBefore - data.downloads.length,
  };
}

// ─── 9.51 (audit B5) : résolution STABLE par horodatage ─────────────────────
// Les callbacks d'historique référencent l'`at` de l'entrée (horodatage de
// création, unique) au lieu de sa position : un lot qui se termine ou une
// recherche qui s'ajoute pendant que l'écran est ouvert ne décale PLUS les
// clics (l'indice glissait d'une ligne → mauvaise entrée ouverte/supprimée).

/** Recherche par horodatage exact (boutons récents) — pur. */
export function findSearchByAt(at: number): { q: string } | undefined {
  return listHistory().searches.find((e) => Number(e.at) === Number(at));
}

export function findViewByAt(at: number): { title: string; url: string } | undefined {
  return listHistory().views.find((e) => Number(e.at) === Number(at));
}

/** Lot d'un chat par horodatage (scopage propriétaire conservé). */
export function findDownloadByAt(chatId: number, at: number): HistoryDownloadEntry | undefined {
  return listDownloadHistory(chatId).find((e) => Number(e.at) === Number(at));
}

/** Supprime UN élément d'un onglet par horodatage (retourne false si absent). */
export function deleteHistoryByAt(tab: "search" | "view", at: number): boolean {
  const data = listHistory();
  const before = tab === "search" ? data.searches.length : data.views.length;
  if (tab === "search") data.searches = data.searches.filter((e) => Number(e.at) !== Number(at));
  else data.views = data.views.filter((e) => Number(e.at) !== Number(at));
  const after = tab === "search" ? data.searches.length : data.views.length;
  if (after === before) return false;
  writeJson(historyFile(), data);
  return true;
}

/** Supprime UN élément d'un onglet (index dans la liste courante). */
export function deleteHistoryItem(tab: HistoryTab, index: number): void {
  const data = listHistory();
  if (index < 0) return;
  if (tab === "search" && index < data.searches.length) data.searches.splice(index, 1);
  if (tab === "view" && index < data.views.length) data.views.splice(index, 1);
  if (tab === "dl" && index < data.downloads.length) data.downloads.splice(index, 1);
  writeJson(historyFile(), data);
}

/**
 * 9.53 : effacement de l'historique d'UN chat (l'écran « 🗑 Effacer » d'un
 * utilisateur ne retire QUE ses entrées attribuées ; les entrées legacy sans
 * attribution ne sont pas touchées par un autre utilisateur).
 */
export function clearHistoryOf(chatId: number): { views: number; searches: number; downloads: number } {
  const data = listHistory();
  const before = { views: data.views.length, searches: data.searches.length, downloads: data.downloads.length };
  data.views = data.views.filter((v) => Number(v.chatId) !== Number(chatId));
  data.searches = data.searches.filter((s) => !(s.chatId != null && Number(s.chatId) === Number(chatId)));
  data.downloads = data.downloads.filter((d) => Number(d.chatId) !== Number(chatId));
  writeJson(historyFile(), data);
  return {
    views: before.views - data.views.length,
    searches: before.searches - data.searches.length,
    downloads: before.downloads - data.downloads.length,
  };
}

export function clearHistory(tab: HistoryTab | "all"): void {
  if (tab === "all") {
    writeJson(historyFile(), emptyHistory());
    return;
  }
  const data = listHistory();
  if (tab === "search") data.searches = [];
  if (tab === "view") data.views = [];
  if (tab === "dl") data.downloads = [];
  writeJson(historyFile(), data);
}

// ─── Filtres favoris (réels : langue observée, format, tri — rien d'inventé) ─

export interface FavFilters {
  lang: "ALL" | "VF" | "VOSTFR";
  format: "ALL" | "saison" | "film" | "oav";
  sort: "recent" | "alpha";
}

export const DEFAULT_FAV_FILTERS: FavFilters = { lang: "ALL", format: "ALL", sort: "recent" };

export function formatFromSeasonName(name: string | undefined): "saison" | "film" | "oav" | undefined {
  const n = String(name || "").toLowerCase();
  if (!n) return undefined;
  if (n.startsWith("film")) return "film";
  if (n.startsWith("oav")) return "oav";
  if (n.startsWith("saison")) return "saison";
  return undefined;
}

/** Filtrage PUR des favoris (les entrées sans donnée restent visibles en « toutes »). */
export function filterFavorites(entries: FavoriteEntry[], filters: FavFilters): FavoriteEntry[] {
  const out = entries.filter((e) => {
    if (filters.lang !== "ALL" && (e.lang ?? "VOSTFR") !== filters.lang) return false;
    if (filters.format !== "ALL" && (e.format ?? "saison") !== filters.format) return false;
    return true;
  });
  if (filters.sort === "alpha") out.sort((a, b) => a.title.localeCompare(b.title, "fr"));
  else out.sort((a, b) => b.addedAt - a.addedAt);
  return out;
}

/** Pagination PURE des favoris. */
export function favPage(
  entries: FavoriteEntry[],
  page: number,
): { slice: FavoriteEntry[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(entries.length / FAVORITES_PER_PAGE));
  const safe = Math.max(0, Math.min(page, pages - 1));
  return { slice: entries.slice(safe * FAVORITES_PER_PAGE, safe * FAVORITES_PER_PAGE + FAVORITES_PER_PAGE), page: safe, pages };
}
