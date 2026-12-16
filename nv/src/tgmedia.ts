/**
 * nv — tgmedia.ts : affiches hébergées par TELEGRAM pour l'INLINE (9.61).
 *
 * Mission : les résultats inline affichent des VRAIES affiches sans dépendre
 * de nos URL publiques /p//t/ — Telegram héberge l'image et on réutilise son
 * `file_id` (InlineQueryResultCachedPhoto).
 *
 * Pipeline (réutilise TOUT le 9.60, aucun système parallèle) :
 *
 *   animeUrl ──► cachedTgPhoto()  [lecture seule, zéro réseau]
 *                   │  entrée ?  ──► InlineQueryResultCachedPhoto
 *                   └─ absence ──► ensureTgPhoto() :
 *                        getPosterMedia (9.60 : download+sniff+JPEG+cache
 *                        disque) ──► sha256 ──► upload UNE fois vers la
 *                        destination configurée (NV_MEDIA_STORAGE_CHAT_ID,
 *                        JAMAIS la conversation d'un utilisateur) ──►
 *                        photo[].file_id (plus grande taille) ──► persisté
 *                        dans nv/data/tgmedia.json (atomique) ──► la requête
 *                        SUIVANTE répond en cached photo.
 *
 * Garde-fous (Railway : ~729 Mo / 2 CPU) :
 *   - réponse inline TOUJOURS immédiate (lecture cache seulement) ;
 *   - préchauffage SÉQUENTIEL des premiers résultats (bot.ts), jamais massif ;
 *   - single-flight par animeUrl (download ET upload) ;
 *   - backoff d'échec (10 min) : un upload raté ne remartèle pas à chaque
 *     recherche ; UNE récupération contrôlée par affiche changée (sha
 *     différent → re-upload), jamais de boucle ;
 *   - file_id INVALIDE signalé → invalidateTgPhoto() (retire le mapping,
 *     PAS les caches disque : cache local ≠ invalidation Telegram) ;
 *   - un file_id est PROPRE AU BOT : le stockage ne se partage jamais entre
 *     deux tokens (clé de fichier = botId fourni par bot.ts) ;
 *   - mapping persistant borné (2 000 entrées, FIFO) — on ne supprime pas
 *     des mappings valides par nettoyage d'image.
 *
 * Sans destination configurée : rend null + UN warning explicite — le repli
 * (photos par URL 9.60 / articles) reste honnête, jamais de faux succès.
 */
import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import { getPosterMedia, registerThumbSource, thumbIdOf, type PosterMedia } from "./thumbs.js";
import { nvDataDir } from "./paths.js";

/** Version du pipeline image (change = re-upload des anciennes entrées). */
export const TG_MEDIA_VERSION = 2; // JPEG 9.60/9.61 : ≤ 800×1200, cible ≤ 1 Mo
/** Mapping persistant : 2 000 affiches (~1 Mo de JSON), FIFO. */
const TG_MEDIA_MAX_ENTRIES = 2000;
/** Backoff après un échec d'upload (pas de martèlement à chaque recherche). */
const TG_MEDIA_FAIL_BACKOFF_MS = 10 * 60_000;

export interface TgPhotoEntry {
  /** Identité canonique de l'affiche : l'URL catalogue de l'animé. */
  animeUrl: string;
  /** Id stable inline (empreinte 16 hex de l'URL — jointure registre thumbs). */
  id: string;
  /** file_id Telegram (PROPRE au bot — cf. botKey). */
  fileId: string;
  fileUniqueId?: string;
  /** SHA-256 du JPEG normalisé téléversé (détection d'affiche changée). */
  sha256: string;
  width: number;
  height: number;
  createdAt: number;
  /** Version du pipeline image au moment de l'upload. */
  version: number;
}

/** Réponse de lecture pour les résultats inline. */
export interface TgPhotoRef {
  fileId: string;
  width?: number;
  height?: number;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface TgMediaIo {
  /** Média JPEG normalisé par id (défaut : thumbs.getPosterMedia). */
  getMedia?: (id: string) => Promise<PosterMedia | null>;
  /**
   * Upload du JPEG vers la destination de stockage — rend le MESSAGE
   * Telegram (dont photo[]) ou null (échec/absence de destination).
   * Injecté par bot.ts : api.sendPhotoFile(env.mediaStorageChatId, jpeg).
   */
  uploadPhoto?: (jpeg: Buffer) => Promise<any>;
}

// ─── PURS ───────────────────────────────────────────────────────────────────

/**
 * PUR : la meilleure taille d'un tableau photo Telegram — la plus GRANDE
 * (aire), à égalité la dernière (convention sendPhotoUrl 9.37).
 */
export function bestPhotoSize(
  photo: unknown,
): { fileId: string; width: number; height: number; fileUniqueId?: string } | null {
  if (!Array.isArray(photo)) return null;
  let best: { fileId: string; width: number; height: number; fileUniqueId?: string } | null = null;
  for (const p of photo) {
    if (!p || typeof p !== "object") continue;
    const fileId = (p as { file_id?: unknown }).file_id;
    if (typeof fileId !== "string" || !fileId) continue;
    const width = Number((p as { width?: unknown }).width) || 0;
    const height = Number((p as { height?: unknown }).height) || 0;
    const fileUniqueId = (p as { file_unique_id?: unknown }).file_unique_id;
    if (!best || width * height >= best.width * best.height) {
      best = {
        fileId,
        width,
        height,
        ...(typeof fileUniqueId === "string" && fileUniqueId ? { fileUniqueId } : {}),
      };
    }
  }
  return best;
}

/** PUR : une destination de stockage est-elle utilisable ? (env valide). */
export function storageConfigured(chatId: string): boolean {
  return (
    /^-?\d{1,32}$/.test(String(chatId || "").trim()) ||
    /^@[A-Za-z0-9_]{4,64}$/.test(String(chatId || "").trim())
  );
}

/** PUR : fichier du mapping persistant (par bot — un file_id n'est PAS partageable). */
export function tgMediaFile(botKey: string): string {
  const safe =
    String(botKey || "default")
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 40) || "default";
  return path.join(nvDataDir(), `tgmedia-${safe}.json`);
}

/** PUR : enregistrements à expulser (FIFO — les plus anciens d'insertion). */
export function pickTgMediaEvictions(entries: TgPhotoEntry[], keep: number): TgPhotoEntry[] {
  if (entries.length <= keep) return [];
  return entries.slice(0, entries.length - keep);
}

// ─── Store persistant (nv/data/tgmedia-<bot>.json, atomique) ────────────────

interface Store {
  entries: Map<string, TgPhotoEntry>; // clé = animeUrl
  failed: Map<string, number>; // animeUrl → dernier échec (backoff)
}

const stores = new Map<string, Store>();
const inflight = new Map<string, Promise<TgPhotoEntry | null>>();
let warnOnce = false;

function getStore(botKey: string): Store {
  let st = stores.get(botKey);
  if (st) {
    // Relecture si le fichier a changé (multi-process : superviseur/bot).
    try {
      const mtime = fs.statSync(tgMediaFile(botKey)).mtimeMs;
      if (mtime !== (st as Store & { mtime?: number }).mtime) {
        stores.delete(botKey);
        st = undefined;
      }
    } catch {}
  }
  if (!st) {
    const entries = new Map<string, TgPhotoEntry>();
    try {
      const raw = JSON.parse(fs.readFileSync(tgMediaFile(botKey), "utf8"));
      if (raw && Array.isArray(raw.entries)) {
        for (const e of raw.entries) {
          if (e && typeof e.animeUrl === "string" && typeof e.fileId === "string" && e.fileId) {
            entries.set(e.animeUrl, e as TgPhotoEntry);
          }
        }
      }
    } catch {}
    const mtime = (() => {
      try {
        return fs.statSync(tgMediaFile(botKey)).mtimeMs;
      } catch {
        return 0;
      }
    })();
    st = { entries, failed: new Map(), ...({ mtime } as object) } as Store & { mtime?: number };
    (st as Store & { mtime?: number }).mtime = mtime;
    stores.set(botKey, st);
  }
  return st;
}

function persistStore(botKey: string, st: Store): void {
  try {
    fs.mkdirSync(nvDataDir(), { recursive: true });
    const file = tgMediaFile(botKey);
    const tmp = `${file}.tmp-${process.pid}`;
    const list = [...st.entries.values()];
    fs.writeFileSync(tmp, JSON.stringify({ version: TG_MEDIA_VERSION, entries: list }), "utf8");
    fs.renameSync(tmp, file);
    try {
      (st as Store & { mtime?: number }).mtime = fs.statSync(file).mtimeMs;
    } catch {}
  } catch {
    // disque plein/lecture seule : mapping best-effort en mémoire.
  }
}

// ─── API ────────────────────────────────────────────────────────────────────

/** Lecture SANS réseau : l'entrée connue d'une affiche (résultats inline). */
export function cachedTgPhoto(botKey: string, animeUrl: string): TgPhotoRef | null {
  const e = getStore(botKey).entries.get(String(animeUrl || ""));
  if (!e || e.version !== TG_MEDIA_VERSION) return null;
  return {
    fileId: e.fileId,
    ...(e.width ? { width: e.width } : {}),
    ...(e.height ? { height: e.height } : {}),
  };
}

/** Retire le mapping d'un file_id INVALIDE (les caches disque restent intacts). */
export function invalidateTgPhoto(botKey: string, animeUrl: string): void {
  const st = getStore(botKey);
  if (st.entries.delete(String(animeUrl || ""))) persistStore(botKey, st);
}

/**
 * Assure l'entrée Telegram d'une affiche : cache → média 9.60 → upload UNE
 * fois → persiste. Rend null si : pas de destination, échec d'upload/backoff,
 * affiche introuvable. Single-flight par animeUrl.
 */
export function ensureTgPhoto(
  botKey: string,
  animeUrl: string,
  storageChatId: string,
  io: TgMediaIo = {},
): Promise<TgPhotoEntry | null> {
  const key = String(animeUrl || "");
  if (!key) return Promise.resolve(null);
  const running = inflight.get(key);
  if (running) return running;
  const task = (async (): Promise<TgPhotoEntry | null> => {
    // Destination de stockage : SANS elle, aucun upload — on ne prétend
    // JAMAIS que le stockage Telegram fonctionne (repli 9.60 honnête).
    if (!storageConfigured(storageChatId)) {
      if (!warnOnce) {
        warnOnce = true;
        console.warn(
          "[nv] inline photos : NV_MEDIA_STORAGE_CHAT_ID n'est pas configuré — crée un canal privé, invite le bot (admin, droit de publication) puis règle NV_MEDIA_STORAGE_CHAT_ID (id numérique ou @nom du canal). Sans cela, les résultats inline retombent sur les photos par URL publique.",
        );
      }
      return null;
    }
    if (!io.uploadPhoto) return null; // pas d'uploader injecté : null net
    const st = getStore(botKey);
    const getMedia = io.getMedia ?? ((id: string) => getPosterMedia(id));
    const upload = (jpeg: Buffer) => io.uploadPhoto!(jpeg);
    // Backoff d'échec : un upload raté ne se re-tente pas avant 10 min.
    const failedAt = st.failed.get(key) || 0;
    if (Date.now() - failedAt < TG_MEDIA_FAIL_BACKOFF_MS) return null;

    const id = thumbIdOf(key);
    const cached = st.entries.get(key);
    // Média local (9.60 : download+sniff+JPEG+cache disque — jamais refait
    // si déjà présent). L'anime est enregistré par l'appelant (bot.ts).
    const media = await getMedia(id);
    if (!media) return null;
    const sha = createHash("sha256").update(media.full).digest("hex");
    // Entrée valide : même image, même version → AUCUN nouvel upload.
    if (cached && cached.version === TG_MEDIA_VERSION && cached.sha256 === sha) {
      st.failed.delete(key);
      return cached;
    }
    // Nouvelle affiche (sha changé) / version périmée / absence → upload
    // (c'est la récupération contrôlée : UNE fois, puis mise à jour).
    // L'échec (permissions, 429 épuisé, réseau) est capturé ICI pour marquer
    // le backoff — le catch externe ne doit pas l'avaler.
    let message: unknown = null;
    try {
      message = await upload(media.full);
    } catch (e: unknown) {
      console.warn(
        `[nv] inline photos : upload refusé (${String((e as { message?: string })?.message || e).slice(0, 120)}) — destination joignable ? (NV_MEDIA_STORAGE_CHAT_ID)`,
      );
    }
    const best = bestPhotoSize((message as { photo?: unknown } | null)?.photo);
    if (!best) {
      st.failed.set(key, Date.now());
      console.warn(
        `[nv] inline photos : upload impossible pour ${key.slice(0, 80)} — la destination de stockage est-elle joignable ? (NV_MEDIA_STORAGE_CHAT_ID)`,
      );
      return null;
    }
    const entry: TgPhotoEntry = {
      animeUrl: key,
      id,
      fileId: best.fileId,
      ...(best.fileUniqueId ? { fileUniqueId: best.fileUniqueId } : {}),
      sha256: sha,
      width: media.width || best.width,
      height: media.height || best.height,
      createdAt: Date.now(),
      version: TG_MEDIA_VERSION,
    };
    st.entries.delete(key);
    st.entries.set(key, entry);
    st.failed.delete(key);
    // FIFO borné : on n'expulse QUE pour rester sous le plafond.
    const evictions = pickTgMediaEvictions([...st.entries.values()], TG_MEDIA_MAX_ENTRIES);
    for (const victim of evictions) st.entries.delete(victim.animeUrl);
    persistStore(botKey, st);
    return entry;
  })()
    .catch(() => null)
    .finally(() => inflight.delete(key));
  inflight.set(key, task);
  return task;
}

/** Enregistre l'anime dans le registre thumbs (source du média) puis assure. */
export function ensureTgPhotoForAnime(
  botKey: string,
  animeUrl: string,
  posterUrl: string | null | undefined,
  storageChatId: string,
  io: TgMediaIo = {},
): Promise<TgPhotoEntry | null> {
  registerThumbSource(animeUrl, posterUrl ?? undefined);
  return ensureTgPhoto(botKey, animeUrl, storageChatId, io);
}

/** Test hook : purge mémoire + fichiers du mapping (jamais en production). */
export function resetTgMediaForTests(botKey = "test"): void {
  stores.delete(botKey);
  inflight.clear();
  try {
    fs.rmSync(tgMediaFile(botKey), { force: true });
  } catch {}
}

/** Test hook : purge mémoire SEULE — simule un redémarrage (le fichier reste). */
export function reloadTgMediaForTests(botKey = "test"): void {
  stores.delete(botKey);
  inflight.clear();
}
