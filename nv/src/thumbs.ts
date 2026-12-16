/**
 * nv — thumbs.ts : vignettes des résultats INLINE Telegram (9.57).
 *
 * TERRAIN (owner, 15/12/2026) : les résultats de recherche inline
 * n'affichaient AUCUNE affiche (zones grises, desktop + mobile). Causes
 * réelles, par ordre d'impact :
 *
 *   1. Le catalogue de PRODUCTION vient du SITEMAP (une requête, tout le
 *      site) — or le sitemap ne porte QUE les slugs : les fiches n'ont
 *      DONC PAS de posterUrl (parseSamaSitemap). Les résultats de
 *      recherche partaient sans vignette du tout.
 *   2. Le « préchargement » d'affiches de bot.ts appelait
 *      fetchAnimePoster(url)… et JETAIT le résultat : rien n'était jamais
 *      conservé pour les requêtes suivantes.
 *   3. Le champ s'appelle `thumbnail_url` depuis Bot API 6.6 (mars 2023) —
 *      le code envoyait l'ancien `thumb_url`.
 *   4. Même avec une URL (vivier trends), l'affiche vit sur le CDN du site
 *      source, qui bloque les IPs de datacenter (403 — le dépôt documente
 *      ce bloc pour son PROPRE VPS, cf. 9.41 / NEBULA_ANIME_PROXY) : le
 *      récupérateur d'images de Telegram est une IP de datacenter.
 *
 * Correctif : les vignettes passent par NOTRE propre URL publique — le bot
 * télécharge l'affiche UNE fois (mêmes en-têtes navigateur + proxy anime
 * que la pipeline NOVABOX, qui fonctionne depuis ce serveur), la met en
 * CACHE DISQUE borné, et la sert avec le content-type exact reniflé dans
 * les octets (une page HTML d'erreur 403 ne sera JAMAIS servie comme
 * image). Telegram (et le client) ne voit qu'une URL HTTPS stable,
 * publique, sans authentification : `<publicUrl>/t/<id>`.
 *
 * Budget (VPS ~729 Mo / 2 CPU) : registre mémoire borné (500 entrées,
 * des chaînes courtes), cache disque borné (300 fichiers ≈ 15 Mo,
 * expulsion LRU), requêtes en single-flight, tampon plafonné à 2 Mo,
 * ZERO latence sur la réponse inline (l'URL est calculée localement ;
 * l'image n'est téléchargée que si Telegram la demande).
 *
 * Repli honnête : affiche introuvable/incorrecte → image de remplacement
 * (losange violet nv, embarquée) — jamais une URL inventée, jamais un
 * échec maquillé : l'échec est loggé, l'image servie est réelle.
 */
import fs from "fs";
import path from "path";
import axios from "axios";
import { inlineId } from "./inline.js";
import { fetchAnimePoster } from "./poster.js";
import { animeProxyOptions } from "../../src/bot/services/scrapingProxy.js";
import { BROWSER_UA } from "./http.js";
import { nvDataDir } from "./paths.js";

// ─── Constantes de budget ───────────────────────────────────────────────────

/** Cache disque : 300 fichiers (~15 Mo d'affiches webp/jpeg). */
export const THUMB_MAX_FILES = 300;
/** Cache disque : une semaine (les affiches changent rarement). */
export const THUMB_TTL_MS = 7 * 24 * 60 * 60_000;
/** Tampon mémoire maximal accepté pour UNE affiche (les vraies : ~30-60 Ko). */
export const THUMB_MAX_BYTES = 2 * 1024 * 1024;
/** Registre id → anime : borné (chaînes courtes, FIFO). */
const REGISTRY_MAX = 500;

// ─── Image de remplacement (embarquée, 100×100, ~1 Ko) ─────────────────────

const PLACEHOLDER_JPEG_BASE64 =
  "/9j/2wBDAAkGBwgHBgkIBwgKCgkLDRYPDQwMDRsUFRAWIB0iIiAdHx8kKDQsJCYxJx8fLT0tMTU3Ojo6Iys/RD84QzQ5Ojf/2wBDAQoKCg0MDRoPDxo3JR8lNzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzf/wAARCABkAGQDASIAAhEBAxEB/8QAGgABAQEAAwEAAAAAAAAAAAAAAAcGAgMEBf/EACsQAAICAQMDAwQBBQAAAAAAAAACAQMEBQYRISLREkFRExQxUgcyQmGhwf/EABkBAQACAwAAAAAAAAAAAAAAAAABAwIEBf/EAB8RAQABBAMBAQEAAAAAAAAAAAABAgMEEhEiMVFhIf/aAAwDAQACEQMRAD8AkwANlIAAAAAAAAAAAAAAAAAAAAAHZRTbkXJTQjWWPPCqsdZkUU25FyU0I1ljzwqrHWZKhtTbVWjUxdfC2Zrx3N7JHxHkus2Zuz+EQwuubaztGpquvhbK3iPUyfhG+J8nxS5X015FL03or1vHDK0cxMEu3XtqzRrpuohnwnntb8yk/E+S7IxtO1PiZhngAaaAAAAAAAAA7KKbci5KaEayx54VVjrMiim3IuSmhGsseeFVY6zJUNqbaq0amLr4WzNeO5vZI+I8l1mzN2fwiDam2qtGpi6+FszXjub2SPiPJoQeDW9XxtGw/ucrmeZ9KIv5afg60RTap+RDN7zhfTXkUvTeivW8cMrRzEwZbSd84udmJjZGM2N9RvSj+v1Rz7c9I4NYTRcouRzTPIle69tWaNdN1EM+E89rfmUn4nyZ4uV9NeRS9N6K9bxwytHMTBLt17as0a6bqIZ8J57W/MpPxPk52TjadqfGMwzwANNAAAAAA+1tXWK9G1KLr6VsrePQzcdyR8wVjHuqyaUuodbKnjlWWekwQ00O1NyW6Nd9G+WswnnuX3Sf2jwbmNkadavExKqGT/kLTMnOwce/FRrPt2b1osczxPHXj/HH+zU491WTSl1DrZU8cqyz0mDmdG5RFyiafrJGtH0rL1POrox6n/qj1vx0SPeZksoBXYsRaif7zyiI4DN7y1/G07DfD9CX5NycfSaOYWJ92/5Bz3XuWrRqZpolbM147V9kj5nwS++63Iue692sseeWZp6zJTk5GvSn0mXWADmMQAAAAAAAGh2puS3Rrvo3y1mE89y+6T+0eCo491WTSl1DrZU8cqyz0mCGmh2puS3Rrvo3y1mE89y+6T+0eDcxsnTrV4mJVQz269y1aNTNNErZmvHavskfM+DhuPdeNp2Gn2NiX5NyeqvieYWJ/unwTK+63Iue692sseeWZp6zJfkZMUxrR6mZL7rci57r3ayx55ZmnrMnWAcxiAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9k=";

/** Image de remplacement (JPEG 100×100, losange violet « ◆ nv »). */
export function placeholderThumb(): Buffer {
  return Buffer.from(PLACEHOLDER_JPEG_BASE64, "base64");
}

// ─── Purs : id, URL publique, reniflage de type, expulsion LRU ─────────────

/** Identifiant de vignette = id STABLE du résultat inline (sha1 de l'URL, 16 hex). */
export function thumbIdOf(animeUrl: string): string {
  return inlineId(animeUrl);
}

/** URL publique de la vignette (publicUrl sans slash final, injecté par bot.ts). */
export function thumbPublicUrl(publicUrl: string, id: string): string {
  return `${String(publicUrl || "").replace(/\/+$/, "")}/t/${id}`;
}

/**
 * PUR : content-type réel reniflé dans les OCTETS (une page HTML d'erreur,
 * un JSON, un SVG ne sont JAMAIS des vignettes — rejet net). Formats que
 * les clients Telegram rendent en vignette inline : JPEG, PNG, GIF, WebP.
 */
export function sniffImageType(
  bytes: Buffer,
): "image/jpeg" | "image/png" | "image/gif" | "image/webp" | null {
  if (!bytes || bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return "image/png";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38)
    return "image/gif";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP")
    return "image/webp";
  return null;
}

/** PUR : fichiers à expulser (les plus anciens au-delà de `keep`) — LRU par mtime. */
export function pickThumbEvictions(
  files: { file: string; mtime: number }[],
  keep: number,
): string[] {
  if (files.length <= keep) return [];
  return [...files]
    .sort((a, b) => a.mtime - b.mtime)
    .slice(0, files.length - keep)
    .map((f) => f.file);
}

// ─── Registre (id → anime + affiche connue) ────────────────────────────────

const registry = new Map<string, { animeUrl: string; posterUrl?: string }>();

/**
 * Enregistre (ou rafraîchit) l'anime derrière une vignette et rend son id.
 * Appelé au MOMENT de construire les résultats (zéro réseau, zéro latence) ;
 * l'affiche connue (vivier trends / page catalogue) est un INDICE qui
 * accélère la route, jamais une exigence.
 */
export function registerThumbSource(animeUrl: string, posterUrl?: string | null): string {
  const key = String(animeUrl || "");
  const id = thumbIdOf(key);
  registry.delete(id);
  registry.set(id, { animeUrl: key, ...(posterUrl ? { posterUrl: String(posterUrl) } : {}) });
  if (registry.size > REGISTRY_MAX) {
    const oldest = registry.keys().next().value;
    if (oldest !== undefined) registry.delete(oldest);
  }
  return id;
}

/** Test hook : purge du registre et des requêtes en cours. */
export function resetThumbRegistryForTests(): void {
  registry.clear();
  inflight.clear();
  mediaInflight.clear();
  posterSizes.clear();
}

// ─── Résolution + cache disque (injectable pour les tests) ─────────────────

export interface ThumbIo {
  /** Affiche d'une page anime (défaut : poster.ts, cache 30 min + dédup). */
  fetchPoster?: (animeUrl: string) => Promise<string | null>;
  /** Octets d'une image (défaut : axios navigateur + proxy anime + garde taille). */
  fetchImage?: (url: string) => Promise<Buffer | null>;
}

const defaultFetchImage = async (url: string): Promise<Buffer | null> => {
  try {
    const res = await axios.get(url, {
      headers: { "User-Agent": BROWSER_UA },
      timeout: 8000,
      responseType: "arraybuffer",
      validateStatus: () => true,
      ...animeProxyOptions(),
    });
    if (res.status !== 200) return null;
    const bytes = Buffer.from(res.data ?? []);
    if (bytes.length === 0 || bytes.length > THUMB_MAX_BYTES) return null;
    if (sniffImageType(bytes) === null) return null; // HTML/JSON/403 → pas une image
    return bytes;
  } catch {
    return null;
  }
};

/** Dossier du cache disque (nv/data/thumbs — git-ignoré). */
export function thumbCacheDir(): string {
  return path.join(nvDataDir(), "thumbs");
}

const inflight = new Map<string, Promise<{ buffer: Buffer; contentType: string } | null>>();

function cacheFileFor(id: string): string {
  return path.join(thumbCacheDir(), id);
}

function readCachedThumb(id: string): { buffer: Buffer; contentType: string } | null {
  try {
    const file = cacheFileFor(id);
    const stat = fs.statSync(file);
    if (Date.now() - stat.mtimeMs > THUMB_TTL_MS) return null; // périmé → re-résoudre
    const buffer = fs.readFileSync(file);
    const contentType = sniffImageType(buffer);
    if (!contentType) return null;
    return { buffer, contentType };
  } catch {
    return null;
  }
}

function writeCachedThumb(id: string, buffer: Buffer): void {
  try {
    const dir = thumbCacheDir();
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${cacheFileFor(id)}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, cacheFileFor(id));
    // Expulsion LRU (borné) : les plus anciennes au-delà du plafond partent.
    const files = fs
      .readdirSync(dir)
      .filter((f) => /^[0-9a-f]{16}$/.test(f))
      .map((f) => {
        try {
          return { file: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs };
        } catch {
          return { file: path.join(dir, f), mtime: 0 };
        }
      });
    for (const victim of pickThumbEvictions(files, THUMB_MAX_FILES)) {
      try {
        fs.rmSync(victim);
      } catch {}
    }
  } catch {
    // disque plein/lecture seule : cache best-effort, jamais bloquant.
  }
}

/**
 * Vignette d'un id enregistré : octets + content-type exacts. Rend null si
 * l'id est INCONNU (→ 404 : pas de sondage de chemins). Un échec de
 * résolution rend l'image de remplacement (réelle, loggée — jamais un
 * succès fabriqué). Single-flight : deux requêtes Telegram simultanées pour
 * la même vignette = UN seul aller réseau.
 */
export function getThumbBytes(
  id: string,
  io: ThumbIo = {},
): Promise<{ buffer: Buffer; contentType: string } | null> {
  const entry = registry.get(String(id || ""));
  if (!entry) return Promise.resolve(null);
  const running = inflight.get(id);
  if (running) return running;
  const task = (async (): Promise<{ buffer: Buffer; contentType: string } | null> => {
    const cached = readCachedThumb(id);
    if (cached) return cached;
    const fetchPoster = io.fetchPoster ?? fetchAnimePoster;
    const fetchImage = io.fetchImage ?? defaultFetchImage;
    let posterUrl = entry.posterUrl ?? null;
    if (!posterUrl) posterUrl = await fetchPoster(entry.animeUrl);
    let bytes: Buffer | null = null;
    if (posterUrl) bytes = await fetchImage(posterUrl);
    if (bytes && sniffImageType(bytes)) {
      writeCachedThumb(id, bytes);
      return { buffer: bytes, contentType: sniffImageType(bytes)! };
    }
    console.warn(
      `[nv] vignette introuvable pour ${entry.animeUrl.slice(0, 80)} — image de remplacement servie`,
    );
    return { buffer: placeholderThumb(), contentType: "image/jpeg" };
  })()
    .catch(() => ({ buffer: placeholderThumb(), contentType: "image/jpeg" }))
    .finally(() => inflight.delete(id));
  inflight.set(id, task);
  return task;
}

// ─── 9.60 : médias JPEG pour résultats PHOTO inline ────────────────────────
//
// Bot API : `photo_url` d'un InlineQueryResultPhoto doit être un JPEG
// (≤ 5 Mo) servi en HTTPS public. Les affiches sources sont souvent en
// PNG/WebP (et le CDN bloque les IP datacenter) → le bot télécharge UNE
// fois, CONVERTIT en JPEG via @napi-rs/canvas (dépendance DÉJÀ présente
// du dépôt — zéro nouvelle dépendance, Skia natif), et sert :
//
//   - /p/<id>  : affiche JPEG pleine (≤ 800×1200, cible ≤ 1 Mo, MAX 5 Mo) ;
//   - /t/<id>  : vignette JPEG (≤ 320×320) ;
//
// Budget (VPS ~729 Mo / 2 CPU) : conversion en single-flight par id,
// préchargement SÉQUENTIEL côté bot.ts (canvas = CPU), cache disque borné
// (200 affiches ≈ 30-80 Mo) + LRU + TTL 7 j, garde anti-décodage aberrant
// (40 MP), tampon source plafonné à 2 Mo (inchangé).

/** JPEG plein : plafond DUR Bot API (photo ≤ 5 Mo). */
export const POSTER_JPEG_MAX_BYTES = 5 * 1024 * 1024;
/** JPEG plein : cible de performance (≈5× sous la limite Bot API). */
export const POSTER_JPEG_TARGET_BYTES = 1024 * 1024;
/** JPEG plein : dimensions maximales (affiches portrait ; rapport conservé). */
export const POSTER_FULL_MAX_W = 800;
export const POSTER_FULL_MAX_H = 1200;
/** Vignette JPEG : dimensions maximales. */
export const POSTER_THUMB_MAX_W = 320;
export const POSTER_THUMB_MAX_H = 320;
/** Garde décodage : au-delà de 40 MP → rejet (décodage aberrant). */
export const POSTER_MAX_PIXELS = 40_000_000;
/** Cache disque des médias : 200 affiches (plein + vignette + méta). */
export const POSTER_MEDIA_MAX_FILES = 200;

export interface PosterMedia {
  /** Affiche JPEG pleine (≤ 5 Mo — cible ≤ 1 Mo). */
  full: Buffer;
  /** Vignette JPEG (≤ 320×320). */
  thumb: Buffer;
  /** Dimensions RÉELLES du JPEG plein (0 si inconnues). */
  width: number;
  height: number;
}

/** URL publique de l'affiche JPEG pleine (photo_url). */
export function posterPublicUrl(publicUrl: string, id: string): string {
  return `${String(publicUrl || "").replace(/\/+$/, "")}/p/${id}`;
}

/** PUR : cible en conservant le RAPPORT — jamais d'agrandissement. */
export function fitWithin(
  w: number,
  h: number,
  maxW: number,
  maxH: number,
): { width: number; height: number } {
  if (!(w > 0) || !(h > 0)) return { width: 0, height: 0 };
  const scale = Math.min(maxW / w, maxH / h, 1);
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

// ─── Canvas (lazy, plateforme sans binaire → repli, jamais de crash) ───────

/* eslint-disable @typescript-eslint/no-explicit-any */
type CanvasImage = { width: number; height: number };
type CanvasLike = {
  loadImage: (b: Buffer) => Promise<CanvasImage & any>;
  createCanvas: (
    w: number,
    h: number,
  ) => { getContext: (kind: string) => any; toBuffer: (mime: string, quality?: number) => Buffer };
};
let canvasModule: CanvasLike | null | undefined; // undefined = pas tenté, null = indisponible
async function getCanvas(): Promise<CanvasLike | null> {
  if (canvasModule === undefined) {
    try {
      canvasModule = (await import("@napi-rs/canvas")) as unknown as CanvasLike;
    } catch {
      canvasModule = null;
    }
  }
  return canvasModule;
}
/** Test hook : canvas réel / factice / indisponible (null). */
export function setCanvasForTests(c: CanvasLike | null | undefined): void {
  canvasModule = c;
}

/**
 * Conversion en JPEG : décode les OCTETS (formats Skia : JPEG/PNG/WebP/GIF
 * premier cadre), redessine aux dimensions cibles (rapport conservé),
 * encode en JPEG en baissant la qualité jusqu'à la cible (dur : 5 Mo).
 * Rend null sur : octets non-image (HTML/JSON reniflés AVANT décodage),
 * décodage impossible, dimensions aberrantes, binaire canvas absent.
 */
async function encodeJpeg(
  bytes: Buffer,
  maxW: number,
  maxH: number,
): Promise<{ buffer: Buffer; width: number; height: number } | null> {
  if (!bytes || !bytes.length || sniffImageType(bytes) === null) return null; // pas une image
  const canvas = await getCanvas();
  if (!canvas) return null;
  try {
    const img = await canvas.loadImage(bytes);
    if (!img || !(img.width > 0) || !(img.height > 0)) return null;
    if (img.width * img.height > POSTER_MAX_PIXELS) return null; // décodage aberrant
    const target = fitWithin(img.width, img.height, maxW, maxH);
    if (!target.width || !target.height) return null;
    const cv = canvas.createCanvas(target.width, target.height);
    const ctx = cv.getContext("2d");
    ctx.drawImage(img, 0, 0, target.width, target.height);
    let best: Buffer | null = null;
    for (const quality of [82, 68, 55, 42]) {
      const out = cv.toBuffer("image/jpeg", quality);
      if (!out || !out.length || sniffImageType(out) !== "image/jpeg") continue;
      best = out;
      if (out.length <= POSTER_JPEG_TARGET_BYTES) break; // cible atteinte
    }
    if (!best || best.length > POSTER_JPEG_MAX_BYTES) return null; // dur Bot API
    return { buffer: best, width: target.width, height: target.height };
  } catch {
    return null;
  }
}

// ─── Cache disque des médias (plein + vignette + dimensions) ───────────────

export function posterMediaCacheDir(): string {
  return path.join(nvDataDir(), "media");
}

function mediaFilesFor(id: string): { full: string; thumb: string; meta: string } {
  const base = path.join(posterMediaCacheDir(), id);
  return { full: `${base}.jpg`, thumb: `${base}.t.jpg`, meta: `${base}.json` };
}

/** Dimensions déjà connues (cache mémoire borné — injecté dans les résultats). */
const posterSizes = new Map<string, { width: number; height: number }>();

export function posterSizeFor(id: string): { width: number; height: number } | null {
  const e = posterSizes.get(String(id || ""));
  return e && e.width > 0 && e.height > 0 ? { width: e.width, height: e.height } : null;
}

function rememberPosterSize(id: string, w: number, h: number): void {
  if (!(w > 0) || !(h > 0)) return;
  posterSizes.delete(id);
  posterSizes.set(id, { width: w, height: h });
  if (posterSizes.size > REGISTRY_MAX) {
    const oldest = posterSizes.keys().next().value;
    if (oldest !== undefined) posterSizes.delete(oldest);
  }
}

function readCachedMedia(id: string): PosterMedia | null {
  try {
    const files = mediaFilesFor(id);
    const stat = fs.statSync(files.full);
    if (Date.now() - stat.mtimeMs > THUMB_TTL_MS) return null; // périmé → re-résoudre
    const full = fs.readFileSync(files.full);
    const thumb = fs.readFileSync(files.thumb);
    if (sniffImageType(full) !== "image/jpeg" || sniffImageType(thumb) !== "image/jpeg")
      return null;
    let width = 0;
    let height = 0;
    try {
      const meta = JSON.parse(fs.readFileSync(files.meta, "utf8"));
      width = Number(meta.w) || 0;
      height = Number(meta.h) || 0;
    } catch {}
    rememberPosterSize(id, width, height);
    return { full, thumb, width, height };
  } catch {
    return null;
  }
}

function writeCachedMedia(id: string, media: PosterMedia): void {
  try {
    const dir = posterMediaCacheDir();
    fs.mkdirSync(dir, { recursive: true });
    const files = mediaFilesFor(id);
    const tmp = `${files.full}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, media.full);
    fs.renameSync(tmp, files.full);
    fs.writeFileSync(files.thumb, media.thumb);
    fs.writeFileSync(files.meta, JSON.stringify({ w: media.width, h: media.height }));
    // Expulsion LRU bornée : les affiches PLEINES portent l'âge ; les
    // artefacts (vignette, méta) du même id partent ensemble.
    const entries = fs
      .readdirSync(dir)
      .filter((f) => /^[0-9a-f]{16}\.jpg$/.test(f))
      .map((f) => {
        try {
          return { file: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs };
        } catch {
          return { file: path.join(dir, f), mtime: 0 };
        }
      });
    for (const victim of pickThumbEvictions(entries, POSTER_MEDIA_MAX_FILES)) {
      const base = victim.slice(0, victim.length - ".jpg".length);
      for (const suffix of [".jpg", ".t.jpg", ".json"]) {
        try {
          fs.rmSync(base + suffix);
        } catch {}
      }
    }
  } catch {
    // disque plein/lecture seule : cache best-effort, jamais bloquant.
  }
}

const mediaInflight = new Map<string, Promise<PosterMedia | null>>();

/** Source brute d'un id : cache 9.57 d'abord (conversion SANS réseau), puis affiche connue / page. */
async function resolveRawBytes(
  id: string,
  entry: { animeUrl: string; posterUrl?: string },
  io: ThumbIo,
): Promise<Buffer | null> {
  const legacy = readCachedThumb(id);
  if (legacy) return legacy.buffer; // déjà téléchargée (9.57) → juste convertir
  const fetchPoster = io.fetchPoster ?? fetchAnimePoster;
  const fetchImage = io.fetchImage ?? defaultFetchImage;
  let posterUrl = entry.posterUrl ?? null;
  if (!posterUrl) posterUrl = await fetchPoster(entry.animeUrl);
  if (!posterUrl) return null;
  return fetchImage(posterUrl);
}

function placeholderMedia(): PosterMedia {
  const ph = placeholderThumb();
  return { full: ph, thumb: ph, width: 100, height: 100 };
}

/**
 * Média JPEG d'un id (plein + vignette + dimensions). Rend null si l'id est
 * INCONNU (→ 404 : pas de sondage). Single-flight par id.
 *
 * RESTART-SAFE : le cache DISQUE prime sur le registre mémoire — une URL
 * encore connue de Telegram (résultats inline en cache) reste servie après
 * un redémarrage du bot tant que le cache n'a pas expiré (TTL 7 j / LRU),
 * sans état persistant non borné ni affaiblissement de la validation.
 * Un échec (affiche introuvable, conversion impossible, canvas absent)
 * rend l'image de remplacement (réelle, loggée — jamais un succès fabriqué).
 */
export function getPosterMedia(id: string, io: ThumbIo = {}): Promise<PosterMedia | null> {
  const key = String(id || "");
  const running = mediaInflight.get(key);
  if (running) return running;
  const task = (async (): Promise<PosterMedia | null> => {
    const cached = readCachedMedia(key);
    if (cached) return cached;
    const entry = registry.get(key);
    if (!entry) return null; // id inconnu (ni disque, ni registre) → 404 net
    const raw = await resolveRawBytes(key, entry, io);
    const full = raw ? await encodeJpeg(raw, POSTER_FULL_MAX_W, POSTER_FULL_MAX_H) : null;
    const thumb = raw ? await encodeJpeg(raw, POSTER_THUMB_MAX_W, POSTER_THUMB_MAX_H) : null;
    if (full && thumb) {
      const media: PosterMedia = {
        full: full.buffer,
        thumb: thumb.buffer,
        width: full.width,
        height: full.height,
      };
      writeCachedMedia(key, media);
      rememberPosterSize(key, media.width, media.height);
      return media;
    }
    if (raw) {
      console.warn(
        `[nv] conversion JPEG impossible (${entry.animeUrl.slice(0, 80)}) — image de remplacement servie`,
      );
    } else {
      console.warn(
        `[nv] affiche introuvable (${entry.animeUrl.slice(0, 80)}) — image de remplacement servie`,
      );
    }
    return placeholderMedia();
  })()
    .catch(() => placeholderMedia())
    .finally(() => mediaInflight.delete(key));
  mediaInflight.set(key, task);
  return task;
}
