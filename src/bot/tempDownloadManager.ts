import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { listDiskClaims } from "./diskClaims.js";
import { planTmpRootDebris, scanTmpRoot } from "./services/tmpDebris.js";

export interface TempDownloadRecord {
  token: string;
  filePath: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sizeMB: number;
  createdAt: number;
  expiresAt: number;
  downloadCount: number;
  /**
   * 9.51 (audit P-2) : horodatage de la dernière écriture du sidecar —
   * limite les réécritures pendant le streaming (un range request ne doit
   * plus payer un writeFileSync). Champ interne, absent des vieux sidecars
   * (undefined → première réécriture au prochain touch).
   */
  sidecarAt?: number;
  meta?: Record<string, any>;
  /** 8.88 : job détenteur (batch novabox) — la purge owner épargne les jobs au claim disque vivant. */
  jobId?: string;
  /**
   * 9.53 (nv multi-utilisateurs) : id Telegram du PROPRIÉTAIRE du fichier
   * (from.id, PAS le chatId — un groupe contient plusieurs utilisateurs).
   * Absent sur les records créés avant 9.53 : attribution inconnue, réservée
   * à la purge GLOBALE (jamais attribuée arbitrairement au demandeur).
   */
  ownerTgId?: number;
}

const TEMP_DOWNLOAD_DIR = path.join(os.tmpdir(), "nebula_temp_downloads");

// Storage safety ceilings — an untrusted WhatsApp user must not be able to
// fill the host disk via temp downloads.
// 8.83 : défaut abaissé à 2 Go — calibré pour les petits conteneurs (7-8 Go)
// où l'ancien 4 Go ne pouvait jamais être atteint sans remplir le disque.
export function getTempMaxTotalBytes(): number {
  const raw = Number(process.env.NEBULA_TEMP_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : 2 * 1024 * 1024 * 1024;
}

/**
 * 9.18yyy : le coffre accepterait-il ce fichier ? (usage actuel + taille vs
 * plafond) — lecture PURE, jamais de throw. Terrain 18/10 run 2 : le coffre
 * était encore occupé par les liens du run précédent (sidecars uuu restaurés
 * au boot) quand E05/E07/E08 ont terminé ; registerTempDownload a jeté
 * « quota reached » et le batch a annoncé « la source les refuse » — faux.
 * Ce prédicat permet au batch de prendre le chemin PRUDENT (lien noCopy
 * depuis le cache de réutilisation) AVANT que register ne jette.
 */
export function wouldExceedTempQuota(sizeBytes: number): boolean {
  try {
    const currentTotal = getTempStorageStats().totalMB * 1024 * 1024;
    return currentTotal + sizeBytes > getTempMaxTotalBytes();
  } catch {
    return false;
  }
}

/**
 * 8.83 — TTL GLISSANT des liens de téléchargement (NEBULA_LINK_TTL_MIN).
 * Défaut 30 min, borné [5, 120]. Chaque téléchargement (GET/HEAD, ranges
 * inclus) relance le délai via touchTempDownload ; la vie TOTALE d'un lien
 * reste plafonnée à 2 h (MAX_LIFETIME_MS) pour préserver l'invariant
 * multi-bots du scan orphelin (seuil 3 h > 2 h de vie possible).
 */
export function getLinkTtlMinutes(): number {
  const raw = Number(process.env.NEBULA_LINK_TTL_MIN);
  const v = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 30;
  return Math.min(120, Math.max(5, v));
}

/** Durée de vie TOTALE maximale d'un lien (de la création à la mort). */
const MAX_LIFETIME_MS = 2 * 60 * 60 * 1000;
const TEMP_MAX_RECORDS = 200;
const ORPHAN_MAX_AGE_MS = 3 * 60 * 60 * 1000; // hard sweep for any orphan > 3h

// Ensure base temp directory exists
try {
  fs.mkdirSync(TEMP_DOWNLOAD_DIR, { recursive: true });
} catch (err: any) {
  console.warn("[TempDownload] Warning creating temp download directory:", err.message);
}

// In-memory registry of active download tokens
const activeDownloads = new Map<string, TempDownloadRecord>();

// ── 9.18uuu : registre PERSISTANT (sidecars JSON) ───────────────────────────
// Terrain 18/10 : le moteur était OOM-tué JUSTE APRÈS la livraison des liens
// ; au redémarrage, la purge boot supprimait les fichiers « orphelins » (leur
// record vivait en mémoire) — l'owner perdait TOUT à chaque crash, sans
// avoir purgé. Chaque record vit désormais aussi dans
// <tmp>/nebula_temp_downloads/<token>.json (écriture atomique) : au boot on
// RESTAURE les records vivants, et la purge ne supprime plus que les vrais
// orphelins. Sidecars réservés aux fichiers DU coffre (noCopy exclu).
function sidecarPath(token: string): string {
  return path.join(TEMP_DOWNLOAD_DIR, `${token}.json`);
}

function writeSidecar(record: TempDownloadRecord): void {
  if (!record.filePath.startsWith(TEMP_DOWNLOAD_DIR)) return; // noCopy : cycle de vie du cache
  try {
    record.sidecarAt = Date.now();
    const tmp = `${sidecarPath(record.token)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record));
    fs.renameSync(tmp, sidecarPath(record.token));
  } catch {} // best-effort : une panne d'écriture ne doit pas casser la livraison
}

/** 9.51 (audit P-2) : réécrire le sidecar au plus une fois par minute —
 * pur et testé. La sémantique crash reste SÛRE : un sidecar plus ancien
 * porte un expiresAt plus court (le lien meurt plus tôt, jamais plus tard).
 */
export const SIDECAR_REWRITE_MIN_MS = 60_000;
export function shouldRewriteSidecar(sidecarAt: number | undefined, now = Date.now()): boolean {
  return now - (sidecarAt ?? 0) >= SIDECAR_REWRITE_MIN_MS;
}

function removeSidecar(token: string): void {
  try {
    fs.rmSync(sidecarPath(token), { force: true });
  } catch {}
}

/**
 * 9.18uuu — restaure les records persistés (appelé au boot AVANT la purge
 * des orphelins). Les liens livrés juste avant un crash redeviennent
 * valides ; les sidecars périmés (TTL dépassé, fichier disparu) sont
 * nettoyés ici. Multi-bots : les sidecars sont partagés comme le coffre —
 * chaque moteur peut servir chaque token (même fichier, même TTL).
 */
export function loadPersistedTempRegistry(): number {
  let restored = 0;
  try {
    if (!fs.existsSync(TEMP_DOWNLOAD_DIR)) return 0;
    for (const file of fs.readdirSync(TEMP_DOWNLOAD_DIR)) {
      if (!file.endsWith(".json")) continue;
      const full = path.join(TEMP_DOWNLOAD_DIR, file);
      try {
        const rec = JSON.parse(fs.readFileSync(full, "utf-8")) as TempDownloadRecord;
        const tokenOk = !!rec?.token && rec.token === file.replace(/\.json$/, "");
        const now = Date.now();
        const expired = now > Number(rec?.expiresAt) || now > Number(rec?.createdAt) + MAX_LIFETIME_MS;
        const fileThere = !!rec?.filePath && fs.existsSync(rec.filePath);
        if (!tokenOk || expired || !fileThere) {
          if (tokenOk && expired && fileThere && rec.filePath.startsWith(TEMP_DOWNLOAD_DIR)) {
            try { fs.unlinkSync(rec.filePath); } catch {}
          }
          fs.rmSync(full, { force: true });
          continue;
        }
        if (!activeDownloads.has(rec.token)) {
          activeDownloads.set(rec.token, rec);
          restored++;
        }
      } catch {
        try { fs.rmSync(full, { force: true }); } catch {}
      }
    }
  } catch {}
  if (restored > 0) {
    console.log(
      `[TempDownload] ♻️ ${restored} lien(s) restauré(s) après redémarrage — les téléchargements livrés survivent au crash.`
    );
  }
  return restored;
}

let detectedServerBaseUrl = process.env.APP_URL || process.env.PUBLIC_URL || "";

/**
 * 9.15b (retour owner) : un APP_URL/PUBLIC_URL sans schéma produisait des
 * liens « dash2.exemple.com/api/... ». Ouverts depuis la page HTML livrée
 * (que WhatsApp Desktop enregistre dans son dossier transfers), un lien
 * sans schéma se résout en CHEMIN LOCAL — file:///C:/.../transfers/
 * dash2.exemple.com/... — et ne télécharge rien. Normalisation : https://
 * ajouté si absent, slashes finaux retirés, whitspace trimé. Pur — testé.
 */
export function normalizePublicBaseUrl(url: string): string {
  const clean = String(url || "").trim().replace(/\/+$/, "");
  if (!clean) return "";
  return /^[a-zA-Z][a-zA-Z0-9+.\-]*:\/\//.test(clean) ? clean : `https://${clean}`;
}

/**
 * Update the runtime server base URL if detected from an incoming request.
 */
export function updateServerBaseUrl(url: string) {
  if (!url) return;
  const cleanUrl = normalizePublicBaseUrl(url);
  const isLocal = cleanUrl.includes("localhost") || cleanUrl.includes("127.0.0.1") || cleanUrl.includes("0.0.0.0");

  // If we haven't set any URL, or if we currently have localhost but received a real external public host, update it
  if (!detectedServerBaseUrl || (detectedServerBaseUrl.includes("localhost") && !isLocal)) {
    detectedServerBaseUrl = cleanUrl;
  }
}

/**
 * Get current public base URL for generating absolute links.
 */
export function getServerBaseUrl(): string {
  // 9.15b : schéma TOUJOURS présent, quelle que soit la source (auto-guérison
  // d'un APP_URL édité sans https:// — les liens restent cliquables).
  if (process.env.APP_URL) {
    return normalizePublicBaseUrl(process.env.APP_URL);
  }
  if (process.env.PUBLIC_URL) {
    return normalizePublicBaseUrl(process.env.PUBLIC_URL);
  }
  if (detectedServerBaseUrl) {
    return normalizePublicBaseUrl(detectedServerBaseUrl);
  }
  return "";
}

// ── 8.88 : purge owner (.purge / .p) — cf. services/diskPurge.ts ────────────

/** Dossier du store des fichiers livrés (chemin réel). */
export function getTempDownloadDir(): string {
  return TEMP_DOWNLOAD_DIR;
}

/** Records vivants de CE moteur (la purge décide ; les autres moteurs ne sont pas visibles). */
export function listTempRecords(): TempDownloadRecord[] {
  return Array.from(activeDownloads.values());
}

/** Suppression immédiate de records (fichier + index). Ne jette jamais. */
export function purgeTempRecords(tokens: string[]): { deletedCount: number; deletedBytes: number; failedCount: number } {
  let deletedCount = 0;
  let deletedBytes = 0;
  let failedCount = 0;
  for (const token of tokens) {
    const record = activeDownloads.get(token);
    if (!record) continue;
    try {
      let size = 0;
      try {
        size = fs.statSync(record.filePath).size;
        fs.rmSync(record.filePath, { force: true });
      } catch {} // fichier déjà absent : le record doit quand même disparaître
      activeDownloads.delete(token);
      removeSidecar(token); // 9.18uuu
      deletedCount++;
      deletedBytes += size;
    } catch {
      failedCount++;
    }
  }
  return { deletedCount, deletedBytes, failedCount };
}

/**
 * Register a large file for time-limited secure public download.
 *
 * @param sourcePath Local filesystem path to the file
 * @param filename Friendly download filename (e.g., "Attack_on_Titan_S01E01_1080P.mp4")
 * @param options Custom options including TTL (default 60 minutes for ZIP, 120 minutes for video), mimeType, and metadata
 */
export function registerTempDownload(
  sourcePath: string,
  filename: string,
  options?: {
    mimeType?: string;
    ttlMinutes?: number;
    moveFile?: boolean;
    /** 9.15 : sert le fichier TEL QUEL (cache de réutilisation) — aucune copie. */
    noCopy?: boolean;
    meta?: Record<string, any>;
    jobId?: string;
    /** 9.53 : propriétaire Telegram du fichier (purge personnelle filtrée). */
    ownerTgId?: number;
  }
): {
  token: string;
  downloadUrl: string;
  expiresAt: number;
  ttlMinutes: number;
  sizeMB: number;
  sizeBytes: number;
  filename: string;
  filePath: string;
} {
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Source file does not exist at: ${sourcePath}`);
  }

  const isZip = filename.toLowerCase().endsWith(".zip") || options?.mimeType === "application/zip";
  const stat = fs.statSync(sourcePath);
  const sizeBytes = stat.size;
  const sizeMB = Number((sizeBytes / 1e6).toFixed(2)); // 9.18mm — Mo décimaux (affichage) : coller aux navigateurs/WhatsApp ; sizeBytes reste la vérité pour la logique
  
  // 8.83 : TTL glissant — défaut NEBULA_LINK_TTL_MIN (30 min) ; une valeur
  // explicite reste honorée, bornée [5, 120]. L'ancien cap dur de 60 min
  // des ZIP est remplacé par le plafond de vie totale (2 h) appliqué dans
  // touchTempDownload.
  const requestedTtl = options?.ttlMinutes;
  const ttlMinutes =
    requestedTtl !== undefined
      ? Math.min(120, Math.max(5, Math.floor(requestedTtl)))
      : getLinkTtlMinutes();
  const mimeType = options?.mimeType || (isZip ? "application/zip" : filename.endsWith(".mp4") ? "video/mp4" : "application/octet-stream");

  // Secure unguessable 48-char random token
  // Enforce global storage ceilings before copying anything to disk.
  // 9.51 (audit P-1) : le scan du dossier (readdir+stat par fichier) n'est
  // plus calculé SYSTÉMATIQUEMENT — seulement si le quota peut s'appliquer.
  // noCopy (cache de réutilisation, cap dédié) ne paie plus le scan ; un lot
  // de N épisodes évite jusqu'à 2 scans complets par épisode.
  if (activeDownloads.size >= TEMP_MAX_RECORDS) {
    throw new Error("Temporary download storage is full (record limit). Please try again later.");
  }
  // 9.15 : noCopy = le fichier vit dans le cache de réutilisation (cap dédié
  // NEBULA_REUSE_MAX_MB) — il n'entre pas dans le quota du coffre temporaire.
  if (!options?.noCopy) {
    const currentTotal = getTempStorageStats().totalMB * 1024 * 1024;
    if (currentTotal + sizeBytes > getTempMaxTotalBytes()) {
      throw new Error("Temporary download storage quota reached. Please try again later.");
    }
  }

  const token = crypto.randomBytes(24).toString("hex");
  const sanitizedName = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
  // noCopy : le token sert le fichier TEL QUEL (chemin du cache 9.15) — zéro
  // copie disque, livraison instantanée.
  const destinationPath = options?.noCopy
    ? path.resolve(sourcePath)
    : path.join(TEMP_DOWNLOAD_DIR, `${token}_${sanitizedName}`);

  // Move or copy file into dedicated temp store
  if (options?.noCopy) {
    // rien à déplacer — voir ci-dessus
  } else if (options?.moveFile) {
    try {
      fs.renameSync(sourcePath, destinationPath);
    } catch {
      fs.copyFileSync(sourcePath, destinationPath);
      try {
        fs.unlinkSync(sourcePath);
      } catch {}
    }
  } else {
    fs.copyFileSync(sourcePath, destinationPath);
  }

  const now = Date.now();
  const expiresAt = now + ttlMinutes * 60 * 1000;

  const record: TempDownloadRecord = {
    token,
    filePath: destinationPath,
    filename: sanitizedName,
    mimeType,
    sizeBytes,
    sizeMB,
    createdAt: now,
    expiresAt,
    downloadCount: 0,
    meta: options?.meta,
    jobId: options?.jobId,
    ...(options?.ownerTgId ? { ownerTgId: Math.floor(options.ownerTgId) } : {})
  };

  activeDownloads.set(token, record);
  writeSidecar(record); // 9.18uuu : le lien doit survivre à un crash/redémarrage

  const baseUrl = getServerBaseUrl();
  const downloadUrl = baseUrl ? `${baseUrl}/api/media/download/${token}` : `/api/media/download/${token}`;

  console.log(`[TempDownload] Registered temporary download: ${sanitizedName} (${sizeMB} MB), Token: ${token}, TTL: ${ttlMinutes}m (Expires at ${new Date(expiresAt).toLocaleTimeString()})`);

  return {
    token,
    downloadUrl,
    expiresAt,
    ttlMinutes,
    sizeMB,
    sizeBytes,
    filename: sanitizedName,
    filePath: destinationPath
  };
}

/**
 * Retrieve active download record by token, verifying TTL and file presence.
 */
/**
 * 8.83 — TTL glissant : chaque téléchargement relance le délai d'expiration
 * de CE fichier. Ne ressuscite jamais un lien expiré, ne lève jamais, et ne
 * dépasse jamais createdAt + 2 h (vie totale plafonnée).
 */
export function touchTempDownload(token: string): boolean {
  const record = activeDownloads.get(token);
  if (!record) return false;
  const now = Date.now();
  if (now > record.expiresAt) return false; // expiré : on ne ressuscite pas
  try {
    if (!fs.existsSync(record.filePath)) return false;
  } catch {
    return false;
  }
  record.expiresAt = Math.min(now + getLinkTtlMinutes() * 60 * 1000, record.createdAt + MAX_LIFETIME_MS);
  // 9.51 (audit P-2) : le sidecar n'est réécrit qu'au plus une fois par
  // minute — un stream vidéo émet des DIZAINES de range requests, chacune
  // payait writeFileSync+renameSync sur l'event loop. La survie crash reste
  // assurée (borne inférieure du TTL), le TTL glissant reste exact en RAM.
  if (shouldRewriteSidecar(record.sidecarAt, now)) {
    writeSidecar(record); // 9.18uuu : TTL glissant persisté
  }
  return true;
}

/**
 * 9.51 (audit B4 — P2.D) : consultation PURE d'un record — même validité que
 * getTempDownload (TTL + fichier présents) mais SANS compteur, SANS purge.
 * Fait pour les CHEMINS DE RENDU (écrans Telegram, pages de lot, dashboard) :
 * afficher un état ne doit plus gonfler downloadCount (métriques faussées)
 * ni déclencher la suppression du fichier (lecture destructive).
 * Le VRAI accès média (/d/, /api/media/download/) garde getTempDownload.
 */
export function peekTempDownload(token: string): TempDownloadRecord | null {
  const record = activeDownloads.get(token);
  if (!record) return null;
  const now = Date.now();
  if (now > record.expiresAt) return null; // expiré : signalé, mais rien n'est touché
  try {
    if (!fs.existsSync(record.filePath)) return null;
  } catch {
    return null;
  }
  return record;
}

export function getTempDownload(token: string): TempDownloadRecord | null {
  const record = activeDownloads.get(token);
  if (!record) return null;

  const now = Date.now();
  if (now > record.expiresAt) {
    // Expired - clean up immediately
    try {
      if (fs.existsSync(record.filePath)) {
        fs.unlinkSync(record.filePath);
      }
    } catch {}
    activeDownloads.delete(token);
    removeSidecar(token); // 9.18uuu
    return null;
  }

  if (!fs.existsSync(record.filePath)) {
    activeDownloads.delete(token);
    removeSidecar(token); // 9.18uuu
    return null;
  }

  record.downloadCount++;
  return record;
}

/**
 * Automatically delete generated ZIP files from the temporary directory after 60 minutes
 * to ensure server storage remains optimized.
 */
export function cleanupExpiredZipFiles(): { cleanedFiles: number; freedBytes: number; freedMB: number } {
  const now = Date.now();
  let cleanedFiles = 0;
  let freedBytes = 0;

  // 1. Sweep expired in-memory active download records
  for (const [token, record] of activeDownloads) {
    // 8.83 : seul expiresAt décide (TTL glissant, plafonné à 2 h de vie
    // totale) — l'ancienne clause « zip tué à 60 min d'âge » est retirée.
    const isExpired = now > record.expiresAt;

    if (isExpired) {
      try {
        if (fs.existsSync(record.filePath)) {
          const stats = fs.statSync(record.filePath);
          freedBytes += stats.size;
          fs.unlinkSync(record.filePath);
          cleanedFiles++;
        }
      } catch (err: any) {
        console.warn(`[TempDownload] Error removing expired file ${record.filePath}:`, err.message);
      }
      activeDownloads.delete(token);
      removeSidecar(token); // 9.18uuu
    }
  }

  // 2. Scan TEMP_DOWNLOAD_DIR for orphaned files: anything older than 3h
  // (safety net for records that were never accessed after their TTL
  // expired). 8.83 : les fichiers ayant un record VIVANT dans CE moteur ne
  // sont jamais purgés ici, même vieux — le TTL glissant peut les servir
  // jusqu'à 2 h. Le seuil orphelin est unifié à 3 h (> vie totale max 2 h)
  // pour ne jamais supprimer un fichier encore servi par un AUTRE moteur
  // (dossier partagé, records non visibles entre moteurs).
  const livePaths = new Set<string>();
  for (const record of activeDownloads.values()) livePaths.add(record.filePath);
  try {
    if (fs.existsSync(TEMP_DOWNLOAD_DIR)) {
      const files = fs.readdirSync(TEMP_DOWNLOAD_DIR);
      for (const file of files) {
        const fullPath = path.join(TEMP_DOWNLOAD_DIR, file);
        if (livePaths.has(fullPath)) continue;
        try {
          const stats = fs.statSync(fullPath);
          const ageMs = now - stats.mtimeMs;
          const maxAge = ORPHAN_MAX_AGE_MS;
          if (ageMs >= maxAge) {
            freedBytes += stats.size;
            fs.unlinkSync(fullPath);
            cleanedFiles++;
            console.log(`[TempDownload] 🧹 Purged orphaned file from temp storage: ${file} (Age: ${Math.round(ageMs / 60000)}m)`);
          }
        } catch {}
      }
    }
  } catch (err: any) {
    console.warn("[TempDownload] Error scanning TEMP_DOWNLOAD_DIR:", err.message);
  }

  // 3. 8.90 : débris animés À LA RACINE du tmpdir (préfixes batch_/comp_/
  // nebula_ytdlp_/… + fichiers média — cf. services/tmpDebris.ts). L'ancien
  // scan ne voyait que certains .zip : les épisodes .mp4 interrompus
  // (update en plein batch, crash) restaient à jamais. Politique d'âge
  // conservatrice (3 h, alignée sur le seuil orphelin) + fenêtre des claims
  // vivants : un batch en cours n'est jamais saboté.
  try {
    const debrisPlan = planTmpRootDebris(scanTmpRoot(os.tmpdir()), {
      liveClaims: listDiskClaims().map(c => ({ jobId: c.jobId, createdAt: c.createdAt })),
      now,
      minAgeMs: ORPHAN_MAX_AGE_MS
    });
    for (const e of debrisPlan.toDelete) {
      try {
        fs.rmSync(e.fullPath, { recursive: true, force: true });
        freedBytes += e.sizeBytes;
        cleanedFiles++;
        console.log(`[TempDownload] 🧹 Purged tmp root debris: ${e.name} (Age: ${Math.round((now - e.mtimeMs) / 60000)}m)`);
      } catch {}
    }
  } catch {}

  const freedMB = Number((freedBytes / (1024 * 1024)).toFixed(2));
  if (cleanedFiles > 0) {
    console.log(`[TempDownload] 🧹 Automated Cleanup Completed: ${cleanedFiles} expired file(s) deleted, ${freedMB} MB freed from server storage.`);
  }

  return { cleanedFiles, freedBytes, freedMB };
}

/**
 * Periodically purge expired files from memory and disk.
 */
export function sweepExpiredDownloads() {
  cleanupExpiredZipFiles();
}

/**
 * Get current temporary storage usage statistics.
 */
export function getTempStorageStats() {
  let totalBytes = 0;
  let zipCount = 0;
  let otherCount = 0;
  let oldestZipAgeMinutes = 0;
  const now = Date.now();

  try {
    if (fs.existsSync(TEMP_DOWNLOAD_DIR)) {
      const files = fs.readdirSync(TEMP_DOWNLOAD_DIR);
      for (const file of files) {
        if (file.endsWith(".json")) continue; // 9.51 : sidecars de registre, pas du coffre
        const fullPath = path.join(TEMP_DOWNLOAD_DIR, file);
        try {
          const stats = fs.statSync(fullPath);
          totalBytes += stats.size;
          if (file.toLowerCase().endsWith(".zip")) {
            zipCount++;
            const ageMin = Math.round((now - stats.mtimeMs) / 60000);
            if (ageMin > oldestZipAgeMinutes) oldestZipAgeMinutes = ageMin;
          } else {
            otherCount++;
          }
        } catch {}
      }
    }
  } catch {}

  return {
    totalFiles: zipCount + otherCount,
    zipCount,
    otherCount,
    totalMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
    oldestZipAgeMinutes,
    zipRetentionLimitMinutes: 60,
    activeTokensCount: activeDownloads.size,
    tempDirectory: TEMP_DOWNLOAD_DIR,
  };
}

/**
 * Startup purge (audit 8.16). The token registry lives in memory, so after a
 * restart EVERY file in TEMP_DOWNLOAD_DIR is unreachable — including debris
 * from OOM-killed runs (kernel kills bypass `finally` cleanup) that otherwise
 * lingers up to 3h and saturates the 4 GB quota: a fresh batch then fails
 * with "Temporary download storage quota reached" even though nothing valid
 * is stored. Also removes cat_catch_* HLS staging dirs and batch_zip_* dirs
 * from os.tmpdir(), which no other sweep covers. Safe with a single bot
 * instance (the documented deployment); tokens of the previous process died
 * with it, so the files are already unreachable.
 */
export function purgeStartupOrphans(): { cleanedItems: number; freedBytes: number } {
  let cleanedItems = 0;
  let freedBytes = 0;

  // 9.18m (audit Novabox, flake CI récurrent) : le store réel est PARTAGÉ
  // entre moteurs (et entre workers de test sur un même hôte) — la purge
  // boot ne doit supprimer que ce qu'aucun claim vivant ne peut revendiquer.
  // Un fichier créé APRÈS le début du batch le plus ancien appartient
  // peut-être à un autre moteur en pleine exécution → épargné (il sera
  // balayé au prochain boot sans claim, ou par le TTL du nettoyage
  // périodique). Avant ce correctif, le redémarrage d'un bot supprimait les
  // téléchargements en vol de l'autre (multi-bots), et en CI un worker
  // pouvait voler les débris d'un autre → comptages flaky.
  const liveClaims = listDiskClaims().map((c) => ({ jobId: c.jobId, createdAt: c.createdAt }));
  const oldestClaimStart = liveClaims.length ? Math.min(...liveClaims.map((c) => c.createdAt)) : null;

  // 9.18uuu : les records restaurés (loadPersistedTempRegistry, appelé
  // AVANT cette purge au boot) désignent des fichiers LIVRÉS — jamais
  // orphelins, même si le moteur a crashé juste après la livraison. Les
  // sidecars .json font partie du registre, pas du coffre.
  const livePaths = new Set<string>();
  for (const record of activeDownloads.values()) livePaths.add(record.filePath);
  try {
    if (fs.existsSync(TEMP_DOWNLOAD_DIR)) {
      for (const file of fs.readdirSync(TEMP_DOWNLOAD_DIR)) {
        if (file.endsWith(".json")) continue; // sidecar de registre (9.18uuu)
        const fullPath = path.join(TEMP_DOWNLOAD_DIR, file);
        if (livePaths.has(fullPath)) continue; // lien restauré → le fichier vit
        try {
          const st = fs.statSync(fullPath);
          if (oldestClaimStart !== null && st.mtimeMs >= oldestClaimStart) {
            continue; // fichier frais d'un batch vivant → épargné (conservateur)
          }
          freedBytes += st.size;
          fs.rmSync(fullPath, { recursive: true, force: true });
          cleanedItems++;
        } catch {}
      }
    }
  } catch {}

  // 8.90 : mêmes patterns que .purge et le nettoyage périodique (source de
  // vérité partagée : services/tmpDebris.ts) — âge 0 au boot (les débris du
  // process mort sont inatteignables), mais fenêtre des claims vivants
  // respectée : un AUTRE moteur peut être en plein batch (multi-bots).
  try {
    const debrisPlan = planTmpRootDebris(scanTmpRoot(os.tmpdir()), {
      liveClaims,
      now: Date.now(),
      minAgeMs: 0
    });
    for (const e of debrisPlan.toDelete) {
      try {
        freedBytes += e.sizeBytes;
        fs.rmSync(e.fullPath, { recursive: true, force: true });
        cleanedItems++;
      } catch {}
    }
  } catch {}

  if (cleanedItems > 0) {
    console.log(
      `[TempDownload] 🧹 Startup purge: ${cleanedItems} orphaned item(s) removed, ` +
        `${(freedBytes / 1048576).toFixed(2)} MB freed.`
    );
  }
  return { cleanedItems, freedBytes };
}

// Background cleanup task running every 5 minutes to guarantee ZIP files are cleaned up within 60 minutes
const cleanupTimer = setInterval(sweepExpiredDownloads, 5 * 60 * 1000);
cleanupTimer.unref();

// Startup: purge unreachable debris first (audit 8.16), then the regular sweep
// 8.90 : sous vitest, les workers parallèles créent des fichiers racine
// frais (ex. novaboxBatchFlow) qu'une purge à âge 0 détruirait en plein
// test — le comportement reste couvert par l'appel explicite de
// tests/tempDownloadPurge.test.ts.
if (!process.env.VITEST) {
  loadPersistedTempRegistry(); // 9.18uuu : d'abord restaurer les liens livrés…
  purgeStartupOrphans(); // …puis purger les VRAIS orphelins (pas les restaurés)
  sweepExpiredDownloads();
}
