/**
 * nv — watchlist.ts : 🔔 suivi des animés (9.26, phase 4).
 *
 * Un suivi = un animé + une langue + UNE saison précise (celle où l'on compte
 * les épisodes) + l'utilisateur Telegram qui le suit. Persisté dans
 * nv/data/watchlist.json (git-ignoré) — survit aux redémarrages.
 *
 * HONNÊTETÉ (règle owner) :
 *   - on ne stocke que des faits observés (dernier total d'épisodes CONNU) ;
 *   - la baseline est posée à l'AJOUT (jamais de notification au démarrage) ;
 *   - une notification part SEULEMENT si le total lu sur la page dépasse le
 *     dernier total connu — aucune date de sortie inventée, aucun épisode
 *     annoncé avant disponibilité réelle ;
 *   - chaque suivi porte son propre interrupteur notify (désactiver ≠ suivre
 *     moins : le suivi reste, la notification se tait).
 *
 * La détection est DI (parseFn injecté) : testable sans réseau.
 */

import fs from "fs";
import path from "path";
import { nvDataDir } from "./paths.js";

/**
 * 9.52 : cadence du cycle de vérification (ms) depuis NV_WATCH_INTERVAL_MIN.
 * Bornée [5, 120] min, défaut 30 — protège la source (jamais de tempête),
 * assez fine pour être réactif. Pure et testée.
 */
export function watchTickMs(intervalMin: number): number {
  const raw = Math.floor(Number(intervalMin));
  const min = Number.isFinite(raw) && raw > 0 ? raw : 30;
  return Math.min(120, Math.max(5, min)) * 60_000;
}

export interface WatchEntry {
  chatId: number;
  key: string;
  title: string;
  url: string;
  lang: "VF" | "VOSTFR";
  seasonName?: string;
  seasonUrl?: string;
  posterUrl?: string | null;
  /** Dernier nombre d'épisodes OBSERVÉ (baseline à l'ajout). */
  lastTotal?: number;
  /** Notifications personnelles (désactivables sans retirer le suivi). */
  notify: boolean;
  addedAt: number;
}

export function watchKey(url: string, lang: string, seasonName?: string): string {
  return `${String(url || "").replace(/\/+$/, "")}|${String(lang || "").toUpperCase()}|${String(seasonName || "")}`;
}

export function watchlistFile(): string {
  return path.join(nvDataDir(), "watchlist.json");
}

export function listWatch(): WatchEntry[] {
  try {
    const raw = fs.readFileSync(watchlistFile(), "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as WatchEntry[]) : [];
  } catch {
    return [];
  }
}

export function saveWatch(entries: WatchEntry[]): void {
  try {
    fs.mkdirSync(nvDataDir(), { recursive: true });
    fs.writeFileSync(watchlistFile(), JSON.stringify(entries, null, 2));
  } catch (e: any) {
    console.warn(`[nv] suivis non sauvegardés : ${e?.message || e}`);
  }
}

export function findWatch(entries: WatchEntry[], key: string): WatchEntry | undefined {
  return entries.find((e) => e.key === key);
}

/** Ajout avec dédoublonnage par clé (retourne false si déjà suivi). */
export function addWatch(
  entries: WatchEntry[],
  entry: Omit<WatchEntry, "key" | "addedAt">,
): { entries: WatchEntry[]; added: boolean } {
  const key = watchKey(entry.url, entry.lang, entry.seasonName);
  if (entries.some((e) => e.key === key)) return { entries, added: false };
  const full: WatchEntry = { ...entry, key, addedAt: Date.now() };
  const next = [...entries, full];
  saveWatch(next);
  return { entries: next, added: true };
}

/** Retrait (retourne false si le suivi n'existait pas). */
export function removeWatch(entries: WatchEntry[], key: string): { entries: WatchEntry[]; removed: boolean } {
  if (!entries.some((e) => e.key === key)) return { entries, removed: false };
  const next = entries.filter((e) => e.key !== key);
  saveWatch(next);
  return { entries: next, removed: true };
}

/** 9.53 : comptage des suivis d'un chat (fiche admin). Pur. */
export function countWatchOf(chatId: number): number {
  return listWatch().filter((e) => Number(e.chatId) === Number(chatId)).length;
}

/** 9.53 : suppression des suivis d'UN utilisateur (effacement de données). */
export function removeWatchOf(chatId: number): number {
  const entries = listWatch();
  const next = entries.filter((e) => Number(e.chatId) !== Number(chatId));
  if (next.length === entries.length) return 0;
  saveWatch(next);
  return entries.length - next.length;
}

/** Bascule les notifications d'un suivi (le suivi reste). */
export function toggleWatchNotify(entries: WatchEntry[], key: string): { entries: WatchEntry[]; on: boolean | null } {
  const idx = entries.findIndex((e) => e.key === key);
  if (idx < 0) return { entries, on: null };
  const next = [...entries];
  next[idx] = { ...next[idx], notify: !next[idx].notify };
  saveWatch(next);
  return { entries: next, on: next[idx].notify };
}

export interface WatchUpdate {
  entry: WatchEntry;
  /** Épisodes nouvellement disponibles (numéros), déjà bornés et triés. */
  newEpisodes: number[];
  /** Total lu sur la page (nouveau lastTotal). */
  total: number;
}

/**
 * Détection PURE des nouveaux épisodes (DI : parseFn = parseEpisodes du
 * pipeline novobox). Pour chaque suivi muni d'une saison :
 *   - total = max des longueurs de listes de la page ;
 *   - si lastTotal est inconnu → BASELINE uniquement (retour vide : on ne
 *     notifie jamais sur ce qu'on n'a jamais observé) ;
 *   - si total > lastTotal → épisodes lastTotal+1..total.
 * Les mises à jour (lastTotal) sont retournées SONT appliquées par l'appelant.
 */
export async function checkWatchUpdates(
  entries: WatchEntry[],
  parseFn: (url: string) => Promise<Record<number, string[]>>,
): Promise<WatchUpdate[]> {
  const updates: WatchUpdate[] = [];
  for (const entry of entries) {
    if (!entry.seasonUrl) continue;
    let lists: Record<number, string[]> = {};
    try {
      lists = await parseFn(`${entry.seasonUrl.replace(/\/+$/, "")}/episodes.js`);
    } catch {
      continue; // page momentanément illisible → pas de notification, pas de perte
    }
    const total = Math.max(0, ...Object.values(lists ?? {}).map((arr) => arr?.length ?? 0));
    if (total <= 0) continue;
    if (entry.lastTotal == null) {
      updates.push({ entry, newEpisodes: [], total }); // baseline
      continue;
    }
    if (total > entry.lastTotal) {
      const newEpisodes: number[] = [];
      for (let ep = entry.lastTotal + 1; ep <= total; ep++) newEpisodes.push(ep);
      updates.push({ entry, newEpisodes, total });
    } else if (total < entry.lastTotal) {
      // La page a rétréci (liste reprise) : on recale silencieusement, sans
      // notifier — jamais d'annonce en recul.
      updates.push({ entry, newEpisodes: [], total });
    }
  }
  return updates;
}

/** Applique les totaux observés (après notification) et persiste. */
export function applyTotals(entries: WatchEntry[], updates: WatchUpdate[]): WatchEntry[] {
  const byKey = new Map(updates.map((u) => [u.entry.key, u.total]));
  const next = entries.map((e) => (byKey.has(e.key) ? { ...e, lastTotal: byKey.get(e.key) } : e));
  saveWatch(next);
  return next;
}
