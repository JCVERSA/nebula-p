/**
 * nv — LIVRAISON : portage du CŒUR DU BATCH NOVABOX (bot WhatsApp Nebula),
 * exactement ses mécanismes, sans l'UI WhatsApp :
 *
 *   - jobs suivis (batchDownloadManager) : progression par épisode, échec
 *     isolé, états terminaux ;
 *   - garde-fou disque GLOBAL inter-bots (diskClaims 8.78/8.81) : le batch
 *     réclame son besoin RÉEL estimé dans un dossier partagé ;
 *   - garde mémoire (memoryGuard 8.50/9.18uuu/vvv) : cgroup-aware, pauses ;
 *   - quota d'octets du lot (NEBULA_NOVABOX_MAX_BATCH_MB) : un épisode
 *     téléchargé est JAMAIS détruit, seuls les NOUVEAUX lancements cessent ;
 *   - honnêteté qualité (batchRecap 9.18xxx) : la seule vérité est le FICHIER
 *     (taille + hauteur ffprobe) — étiquette corrigée si la source a menti ;
 *   - cache de réutilisation (mediaReuseStore 9.15) : hard link, zéro octet ;
 *   - coffre de livraison (tempDownloadManager 8.83/9.18uuu/yyy) : TTL
 *     glissant, sidecars persistés (les liens survivent à un crash), plafond
 *     2 Go, repli noCopy quand le coffre est plein.
 *
 * Chaque épisode livré remonte IMMÉDIATEMENT via onEpisode (le bot Telegram
 * envoie le lien tout de suite — terrain 13/12 : les liens n'arrivaient jamais).
 */

import fs from "fs";
import os from "os";
import path from "path";
import {
  downloadWithAllMirrorsFallback,
  executeDirectOrFfmpegDownload,
  isVoeStyleUrl,
  resolveCanonicalQualityTrack,
} from "../../src/bot/services/animeStreamExtractor.js";
import { probeVideoInfo } from "../../src/bot/services/mediaToolkit.js";
import { enforceMemoryHeadroom } from "../../src/bot/services/memoryGuard.js";
import {
  animeReuseKey,
  lookupMediaReuse,
  storeMediaReuse,
} from "../../src/bot/services/mediaReuseStore.js";
import { fastLaneMismatch } from "../../src/bot/services/batchRecap.js";
import {
  createBatchJob,
  updateEpisodeProgress,
  updateJobStatus,
  getAllBatchJobs,
} from "../../src/bot/batchDownloadManager.js";
import { acquireDiskClaim, availableForNewClaims } from "../../src/bot/diskClaims.js";
import {
  cleanupExpiredZipFiles,
  getTempStorageStats,
  listTempRecords,
  loadPersistedTempRegistry,
  normalizePublicBaseUrl,
  purgeStartupOrphans,
  purgeTempRecords,
  registerTempDownload,
  sweepExpiredDownloads,
  updateServerBaseUrl,
  wouldExceedTempQuota,
} from "../../src/bot/tempDownloadManager.js";
import { estimateBatchNeedMB, nvEpisodeFilename, splitMirrorsByLanguage } from "./pipeline.js";

export type NvEpisodeOutcome =
  | {
      kind: "link";
      epNum: number;
      filename: string;
      downloadUrl: string;
      sizeMB: number;
      expiresAt: number;
      fromCache: boolean;
      honestLabel?: string;
    }
  | { kind: "fail"; epNum: number; error: string }
  | { kind: "deferred"; epNum: number; reason: string };

export interface NvBatchParams {
  animeTitle: string;
  seasonName: string;
  seasonTag: string;
  lang: string;
  resolution: string;
  episodeNumbers: number[];
  episodes: Record<number, string[]>;
  labels?: Record<number, { host: string; language: string }>;
  /**
   * 9.53 : id Telegram du demandeur (from.id) — chaque fichier livré est
   * attribué à CE propriétaire (purge personnelle filtrée). Absent sur les
   * lots lancés avant 9.53 : attribution inconnue → purge globale seulement.
   */
  ownerTgId?: number;
}

export interface NvBatchDeps {
  /** Téléchargeur (injectable pour les tests) — défaut : le vrai novabox. */
  download?: (
    mirrors: string[],
    resolution: string,
    localPath: string,
    timeoutMs: number,
    onProgress: (pct: number) => void,
  ) => Promise<{ success: boolean; hostName: string }>;
  /** Sonde vidéo (injectable) — défaut : ffprobe réel. */
  probe?: (filePath: string) => Promise<{ height: number | null }>;
  onEpisode?: (outcome: NvEpisodeOutcome) => void;
  onProgress?: (epNum: number, pct: number) => void;
}

const MAX_BATCH_TOTAL_MB = Math.max(1, Number(process.env.NEBULA_NOVABOX_MAX_BATCH_MB || 2048));

/** Boot du système de livraison (une fois, au démarrage du bot). */
export function initNvDelivery(publicBaseUrl: string): void {
  updateServerBaseUrl(normalizePublicBaseUrl(publicBaseUrl));
  loadPersistedTempRegistry(); // 9.18uuu : les liens livrés survivent aux crash
  purgeStartupOrphans();
  sweepExpiredDownloads();
  // 9.51 (audit P-3) : PLUS d'intervalle 60 s ici — le module
  // tempDownloadManager pose DÉJÀ son propre balayage (5 min, unref) et
  // l'expiration de fait reste gérée à la lecture (getTempDownload). Le
  // double balayage refaisait le même scan ~5× entre deux passages utiles.
  // On garde : restauration → purge boot → UN sweep initial (ci-dessus).
}

/** Purge owner : coffre + ZIP périmés (comme .purge du bot WhatsApp). */
export function nvPurge(): { deletedCount: number; freedMB: number } {
  const tokens = listTempRecords().map((r) => r.token);
  const result = purgeTempRecords(tokens);
  const zip = cleanupExpiredZipFiles();
  const freedMB = (result.deletedBytes + zip.freedBytes) / 1048576;
  return {
    deletedCount: result.deletedCount + zip.cleanedFiles,
    freedMB: Math.round(freedMB * 10) / 10,
  };
}

/**
 * 9.53 : ids des jobs de lot EN COURS (fichiers en vol — une purge ne doit
 * jamais saboter un téléchargement actif, cf. spec purge §4).
 */
function activeJobIds(): Set<string> {
  return new Set(
    getAllBatchJobs()
      .filter((j) => j.status === "downloading" || j.status === "packaging")
      .map((j) => j.id),
  );
}

export interface NvPurgeReport {
  deletedCount: number;
  freedMB: number;
  failedCount: number;
  /** Fichiers du demandeur épargnés : leur lot est encore en cours. */
  activeSkipped: number;
  /** Fichiers attribués à d'autres utilisateurs (jamais touchés ici). */
  othersCount: number;
  /** Fichiers sans propriétaire identifiable (pré-9.53) — purge globale seulement. */
  unknownCount: number;
}

/**
 * 9.53 — PURGE PERSONNELLE (/purge) : supprime UNIQUEMENT les fichiers du
 * coffre attribués au demandeur (ownerTgId = from.id). Les fichiers des
 * autres utilisateurs, les fichiers sans propriétaire identifiable et ceux
 * d'un lot EN COURS sont épargnés (comptés honnêtement dans le rapport).
 */
export function nvPurgeOwnedBy(ownerTgId: number): NvPurgeReport {
  const active = activeJobIds();
  const records = listTempRecords();
  const mine = records.filter((r) => r.ownerTgId === Math.floor(Number(ownerTgId)));
  const mineActive = mine.filter((r) => r.jobId && active.has(r.jobId));
  const minePurgeable = mine.filter((r) => !(r.jobId && active.has(r.jobId)));
  const othersCount = records.filter(
    (r) => r.ownerTgId !== undefined && r.ownerTgId !== Math.floor(Number(ownerTgId)),
  ).length;
  const unknownCount = records.filter((r) => r.ownerTgId === undefined).length;
  const result = purgeTempRecords(minePurgeable.map((r) => r.token));
  return {
    deletedCount: result.deletedCount,
    freedMB: Math.round((result.deletedBytes / 1048576) * 10) / 10,
    failedCount: result.failedCount,
    activeSkipped: mineActive.length,
    othersCount,
    unknownCount,
  };
}

/**
 * 9.53 — PURGE GLOBALE (/purgeall, OWNER uniquement) : tous les fichiers du
 * coffre (tous propriétaires, y compris les sans-propriétaire pré-9.53) SAUF
 * ceux d'un lot en cours, puis le nettoyage global habituel (expirés,
 * orphelins, débris — cf. cleanupExpiredZipFiles, inchangé).
 */
export function nvPurgeAll(): NvPurgeReport & { sweptCount: number } {
  const active = activeJobIds();
  const records = listTempRecords();
  const purgeable = records.filter((r) => !(r.jobId && active.has(r.jobId)));
  const activeSkipped = records.length - purgeable.length;
  const result = purgeTempRecords(purgeable.map((r) => r.token));
  const zip = cleanupExpiredZipFiles();
  const freedBytes = result.deletedBytes + zip.freedBytes;
  return {
    deletedCount: result.deletedCount + zip.cleanedFiles,
    freedMB: Math.round((freedBytes / 1048576) * 10) / 10,
    failedCount: result.failedCount,
    activeSkipped,
    othersCount: 0,
    unknownCount: 0,
    sweptCount: zip.cleanedFiles,
  };
}

export function nvDeliveryStats(): { totalMB: number; links: number } {
  const stats = getTempStorageStats();
  return { totalMB: stats.totalMB, links: listTempRecords().length };
}

export function nvRecentJobs() {
  return getAllBatchJobs().slice(-5).reverse();
}

/** Rejette le batch si l'espace disque global ne peut pas l'accueillir (8.78). */
export function nvDiskGuard(
  jobId: string,
  episodeNumbers: number[],
  perEpisodeMB: number,
): { ok: true } | { ok: false; error: string; maxFits: number } {
  const needMB = estimateBatchNeedMB(perEpisodeMB, episodeNumbers.length);
  const claim = acquireDiskClaim(jobId, needMB * 1024 * 1024);
  if (claim.ok) return { ok: true };
  const availableBytes = availableForNewClaims();
  const perEpisodeNeedMB = estimateBatchNeedMB(perEpisodeMB, 1);
  const maxFits =
    availableBytes === null ? 0 : Math.floor(availableBytes / (perEpisodeNeedMB * 1024 * 1024));
  return { ok: false, error: claim.error || "Garde disque : réclamation refusée.", maxFits };
}

/**
 * UN épisode — portage exact du worker novabox (chemin identique, mêmes
 * décisions aux mêmes endroits) : cache → tiers de miroirs → honnêteté
 * qualité → cache de réutilisation → coffre (+ noCopy si plein).
 */
/**
 * 9.63 : honnêteté qualité TOUTE résolution. Retour terrain (Konosuba) : une
 * demande 720P était servie en 1080P (681 Mo) SANS le moindre avertissement
 * — fastLaneMismatch ne surveillait que les fast lanes 480P/360P. Ici la
 * hauteur RÉELLE du fichier (ffprobe) est confrontée à la qualité DEMANDÉE :
 * un écart d'au moins un palier rend l'étiquette réelle (y compris descendre
 * : 1080P demandé, 720P servi). Rend null si honnête, inconnu ou illisible.
 */
export function honestQualityLabel(requestedRes: string, realHeight: number | null): string | null {
  const wanted = /480/.test(requestedRes || "")
    ? 480
    : /720/.test(requestedRes || "")
      ? 720
      : /1080/.test(requestedRes || "")
        ? 1080
        : /360/.test(requestedRes || "")
          ? 360
          : 480;
  const h = Math.floor(Number(realHeight) || 0);
  if (h <= 0) return null; // hauteur inconnue : on ne DEVINE pas
  const palier = h >= 1000 ? 1080 : h >= 700 ? 720 : h >= 430 ? 480 : h >= 340 ? 360 : null;
  if (palier == null || palier === wanted) return null;
  return `${palier}P`;
}

export async function runNvEpisode(
  params: NvBatchParams,
  epNum: number,
  jobId: string,
  deps: NvBatchDeps = {},
): Promise<NvEpisodeOutcome> {
  const download =
    deps.download ??
    (async (mirrors, resolution, localPath, timeoutMs, onProgress) =>
      downloadWithAllMirrorsFallback(mirrors, resolution, localPath, timeoutMs, onProgress));
  const probe = deps.probe ?? probeVideoInfo;
  const epIndex = epNum - 1;
  const { animeTitle, seasonTag, lang, resolution } = params;

  // 9.15 : cache de réutilisation — lien physique, livraison instantanée.
  const reuseKey = animeReuseKey(animeTitle, seasonTag, epNum, lang, resolution);
  try {
    const cached = lookupMediaReuse(reuseKey);
    if (cached) {
      let filename = nvEpisodeFilename(animeTitle, lang, resolution, seasonTag, epNum);
      let honestLabel: string | undefined;
      try {
        const probedCache = await probe(cached.filePath);
        // 9.63 : honnêteté TOUTE qualité (le 480P/360P historique est gardé
        // en second — il rattrape les hauteurs inconnues par la taille).
        const realCache =
          honestQualityLabel(resolution, probedCache.height) ??
          fastLaneMismatch(resolution, cached.bytes, probedCache.height);
        if (realCache) {
          filename = nvEpisodeFilename(animeTitle, lang, realCache, seasonTag, epNum);
          honestLabel = realCache;
        }
      } catch {}
      const rec = registerTempDownload(cached.filePath, filename, {
        noCopy: true,
        jobId,
        ownerTgId: params.ownerTgId,
      });
      updateEpisodeProgress(jobId, epNum, {
        status: "completed",
        progressPercent: 100,
        sizeMB: rec.sizeMB,
        downloadUrl: rec.downloadUrl,
      });
      return {
        kind: "link",
        epNum,
        filename,
        downloadUrl: rec.downloadUrl,
        sizeMB: rec.sizeMB,
        expiresAt: rec.expiresAt,
        fromCache: true,
        honestLabel,
      };
    }
  } catch {} // quota de records → chemin normal (comme novabox)

  updateEpisodeProgress(jobId, epNum, { status: "downloading", progressPercent: 35 });

  // Téléchargement : tiers langue-puis-autre (splitMirrorsByLanguage), succès
  // = fichier existant > 1000 octets — exactement novobox.
  const filename = nvEpisodeFilename(animeTitle, lang, resolution, seasonTag, epNum);
  const localPath = path.join(os.tmpdir(), `nv_${Date.now()}_${epNum}_${filename}`);
  const { primary, secondary } = splitMirrorsByLanguage(
    params.episodes,
    params.labels,
    epIndex,
    lang,
  );
  let success = false;
  let lastError = "Stream unavailable";
  for (const tier of [primary, secondary]) {
    if (success || tier.length === 0) continue;
    // 9.63b (retour owner) : 720P → VOE EN PREMIER. L'étiquette voe est lue
    // dans le PAYLOAD du fichier (file_tag — jamais synthétisée, audit 8.11),
    // alors que le terrain Konosuba a prouvé que les variantes d'ansembed
    // mentaient (480P demandé, flux 1080P servi). Or hostPriority classe voe
    // DERNIER (9) : tant qu'un autre miroir portait l'étiquette, voe n'était
    // JAMAIS consulté. On sonde donc les miroirs voe du lot AVANT la passe
    // générale — et on ne les accepte que sur étiquette EXACTE (sinon la
    // passe générale reste maîtresse).
    if (/^720P$/i.test(resolution)) {
      const voeOnly = tier.filter((u) => isVoeStyleUrl(u));
      if (voeOnly.length > 0) {
        try {
          const voeTrack = await resolveCanonicalQualityTrack(voeOnly, resolution);
          if (voeTrack?.url && voeTrack.exact) {
            const okVoe = await executeDirectOrFfmpegDownload(
              { url: voeTrack.url, headers: voeTrack.headers ?? {} },
              localPath,
              240_000,
              (pct) => deps.onProgress?.(epNum, pct),
            );
            if (okVoe && fs.existsSync(localPath) && fs.statSync(localPath).size > 1000) {
              success = true;
              lastError = "";
              console.log(
                `[nv] piste ${resolution} voe : étiquette exacte (file_tag du payload) via ${voeTrack.mirror}`,
              );
            }
          }
        } catch {
          // voe injoignable → passe générale ci-dessous (comportement 9.63).
        }
      }
    }
    // 9.63 : PISTE EXACTE d'abord — la qualité CLIQUÉE, pas celle du 1er
    // miroir extractible. Retour terrain (Konosuba) : 480P et 720P demandés
    // livraient le MÊME flux 1080P (680 922 554 octets, byte-identique) —
    // downloadWithAllMirrorsFallback télécharge le premier miroir (ansembed)
    // et approxime LOCALEMENT ses pistes, sans jamais consulter le miroir
    // qui porte la vraie piste demandée. resolveCanonicalQualityTrack sonde
    // les miroirs jusqu'à la piste portant l'étiquette demandée (continuation
    // 9.21) — on télécharge CETTE URL précisément.
    if (!success) {
      try {
        const canonical = await resolveCanonicalQualityTrack(tier, resolution);
        if (canonical?.url) {
          const ok = await executeDirectOrFfmpegDownload(
            { url: canonical.url, headers: canonical.headers ?? {} },
            localPath,
            240_000,
            (pct) => deps.onProgress?.(epNum, pct),
          );
          if (ok && fs.existsSync(localPath) && fs.statSync(localPath).size > 1000) {
            success = true;
            lastError = "";
            console.log(
              `[nv] piste exacte ${resolution} : ${canonical.exact ? "étiquette exacte" : `meilleure approximation (${canonical.label})`} via ${canonical.mirror}`,
            );
          }
        }
      } catch {
        // piste canonique injoignable → repli fallback ci-dessous, inchangé.
      }
    }
    if (!success) {
      try {
        const result = await download(tier, resolution, localPath, 240_000, (pct) =>
          deps.onProgress?.(epNum, pct),
        );
        if (result.success && fs.existsSync(localPath) && fs.statSync(localPath).size > 1000) {
          success = true;
        } else if (!result.success) {
          lastError = result.hostName
            ? `miroirs ${result.hostName} indisponibles`
            : "Stream unavailable";
        }
      } catch (e: any) {
        lastError = String(e?.message || e);
      }
    }
  }

  if (!success) {
    if (fs.existsSync(localPath)) {
      try {
        fs.unlinkSync(localPath);
      } catch {}
    }
    updateEpisodeProgress(jobId, epNum, { status: "failed", progressPercent: 0, error: lastError });
    return { kind: "fail", epNum, error: lastError };
  }

  // 9.18xxx/9.63 : honnêteté qualité — la seule vérité est le fichier
  // (hauteur ffprobe). Terrain 18/10 : « 480P » livrés à 710-725 Mo (flux
  // 1080P sous variante mal étiquetée). Terrain 9.63 (Konosuba) : « 720P »
  // servis en 1080P SANS aucun avertissement — la vérification ne couvrait
  // que 480P/360P. Maintenant TOUTE qualité demandée est confrontée à la
  // hauteur réelle (y compris descendante : 1080P demandé, 720P servi).
  let finalFilename = filename;
  let honestLabel: string | undefined;
  try {
    const stSize = fs.statSync(localPath).size;
    const probedFast = await probe(localPath).catch(() => null);
    const real =
      (probedFast ? honestQualityLabel(resolution, probedFast.height) : null) ??
      (probedFast ? null : fastLaneMismatch(resolution, stSize, null)) ??
      (probedFast ? fastLaneMismatch(resolution, stSize, probedFast.height) : null);
    if (real) {
      finalFilename = nvEpisodeFilename(animeTitle, lang, real, seasonTag, epNum);
      honestLabel = real;
      console.warn(
        `[nv] Qualité réelle E${String(epNum).padStart(2, "0")} : ${real} (demandé ${resolution}, ${Math.round(
          stSize / 1e6,
        )} Mo) — étiquette corrigée honnêtement.`,
      );
    }
  } catch {}

  // 9.15 : le fichier entre au cache de réutilisation (lien physique).
  try {
    storeMediaReuse(reuseKey, localPath, finalFilename);
  } catch {}
  // 9.63 : il est AUSSI rangé sous sa qualité RÉELLE — une future demande
  // 1080P doit trouver CE fichier, et une demande 720P ne doit jamais le
  // resservir sous une fausse étiquette (la clé demandée garde l'entrée,
  // avec le nom corrigé honnête).
  if (honestLabel) {
    try {
      storeMediaReuse(
        animeReuseKey(animeTitle, seasonTag, epNum, lang, honestLabel),
        localPath,
        finalFilename,
      );
    } catch {}
  }

  // 9.18yyy : coffre plein → lien noCopy depuis le cache (zéro octet de
  // coffre), sinon livraison classique (moveFile : le staging est consommé).
  const episodeBytes = fs.statSync(localPath).size;
  let tempDownload: ReturnType<typeof registerTempDownload> | null = null;
  if (wouldExceedTempQuota(episodeBytes)) {
    const cachedNow = lookupMediaReuse(reuseKey);
    if (cachedNow) {
      try {
        tempDownload = registerTempDownload(cachedNow.filePath, finalFilename, {
          noCopy: true,
          jobId,
          ownerTgId: params.ownerTgId,
        });
        console.warn(
          `[nv] 🗄️ Coffre de livraison plein — ép. ${epNum} servi sans copie depuis le cache.`,
        );
      } catch {}
    }
  }
  if (!tempDownload) {
    try {
      tempDownload = registerTempDownload(localPath, finalFilename, {
        moveFile: true,
        jobId,
        ownerTgId: params.ownerTgId,
      });
    } catch (err: any) {
      // Différé honnête — jamais « refusé par la source » (9.18yyy).
      if (fs.existsSync(localPath)) {
        try {
          fs.unlinkSync(localPath);
        } catch {}
      }
      return { kind: "deferred", epNum, reason: String(err?.message || err) };
    }
  }

  updateEpisodeProgress(jobId, epNum, {
    status: "completed",
    progressPercent: 100,
    sizeMB: tempDownload.sizeMB,
    downloadUrl: tempDownload.downloadUrl,
  });
  return {
    kind: "link",
    epNum,
    filename: finalFilename,
    downloadUrl: tempDownload.downloadUrl,
    sizeMB: tempDownload.sizeMB,
    expiresAt: tempDownload.expiresAt,
    fromCache: false,
    honestLabel,
  };
}

/**
 * LE BATCH — portage de la boucle novabox : SÉQUENTIEL par défaut
 * (concurrency 1, audit 8.12 : 2 épisodes en parallèle OOM-tuaient le bot),
 * garde mémoire AVANT chaque épisode, quota du lot (jamais détruire un épisode
 * téléchargé), liens livrés AU FIL DE L'EAU via onEpisode.
 */
export async function runNvBatch(
  params: NvBatchParams,
  deps: NvBatchDeps = {},
): Promise<{
  jobId: string;
  diskGuard: { ok: true } | { ok: false; error: string; maxFits: number };
  links: {
    epNum: number;
    downloadUrl: string;
    sizeMB: number;
    filename: string;
    expiresAt: number;
  }[];
  failed: number[];
  deferred: { epNum: number; reason: string }[];
  qualityLies: { epNum: number; real: string; sizeMB: number }[];
  totalMB: number;
}> {
  const batchJob = createBatchJob({
    animeTitle: params.animeTitle,
    season: params.seasonName,
    resolution: params.resolution,
    language: params.lang,
    totalEpisodes: params.episodeNumbers.length,
    episodeNumbers: params.episodeNumbers,
  });
  updateJobStatus(
    batchJob.id,
    "downloading",
    `Traitement de ${params.episodeNumbers.length} épisode(s)`,
  );

  // Garde disque 8.78/8.81 : besoin RÉEL estimé (75 Mo/ép par défaut).
  const diskGuard = nvDiskGuard(batchJob.id, params.episodeNumbers, 75);
  if (!diskGuard.ok) {
    updateJobStatus(batchJob.id, "failed", "Disk guard refused this batch", diskGuard.error);
    return {
      jobId: batchJob.id,
      diskGuard,
      links: [],
      failed: [],
      deferred: [],
      qualityLies: [],
      totalMB: 0,
    };
  }

  const links: {
    epNum: number;
    downloadUrl: string;
    sizeMB: number;
    filename: string;
    expiresAt: number;
  }[] = [];
  const failed: number[] = [];
  const deferred: { epNum: number; reason: string }[] = [];
  const qualityLies: { epNum: number; real: string; sizeMB: number }[] = [];
  let totalMB = 0;
  let quotaExceeded = false;
  /**
   * 9.37 (P3) : échecs TRANSITOIRES (timeout/ECONN/réseau) — UN seul nouvel
   * essai 1,5 s plus tard. Un échec persistant reste un échec (rapporté au
   * récap, relançable par ↻). Les refus de la source (« miroirs …
   * indisponibles », « Stream unavailable ») ne sont PAS retentis : ce ne
   * sont pas des aléas réseau.
   */
  const retriedEpisodes = new Set<number>();
  const TRANSIENT_EPISODE_ERROR =
    /timeout|timed?[\s-]?out|econn|etimedout|eai_again|enotfound|ehostunreach|enetunreach|socket[\s-]?hang[\s-]?up|network|502|503|429/i;

  for (const epNum of params.episodeNumbers) {
    // 8.50/9.18uuu : garde mémoire cgroup-aware AVANT de lancer un pipeline.
    const level = await enforceMemoryHeadroom(`nv batch E${String(epNum).padStart(2, "0")}`);
    if (level === "critical") {
      deferred.push({ epNum, reason: "Pression RAM critique — réessaie dans quelques minutes" });
      continue;
    }
    // 9.18aaaa : le quota borne le lancement de NOUVEAUX épisodes.
    if (quotaExceeded) {
      deferred.push({ epNum, reason: `Quota du lot atteint (${MAX_BATCH_TOTAL_MB} Mo)` });
      continue;
    }

    let outcome = await runNvEpisode(params, epNum, batchJob.id, deps);
    if (
      outcome.kind === "fail" &&
      !retriedEpisodes.has(epNum) &&
      TRANSIENT_EPISODE_ERROR.test(outcome.error)
    ) {
      retriedEpisodes.add(epNum);
      console.warn(
        `[nv] E${String(epNum).padStart(2, "0")} échec transitoire (${outcome.error}) — nouvel essai dans 1,5 s`,
      );
      await new Promise((r) => setTimeout(r, 1500));
      outcome = await runNvEpisode(params, epNum, batchJob.id, deps);
    }
    if (outcome.kind === "link") {
      links.push({
        epNum: outcome.epNum,
        downloadUrl: outcome.downloadUrl,
        sizeMB: outcome.sizeMB,
        filename: outcome.filename,
        expiresAt: outcome.expiresAt,
      });
      totalMB += outcome.sizeMB;
      if (totalMB > MAX_BATCH_TOTAL_MB) quotaExceeded = true;
      if (outcome.honestLabel) {
        qualityLies.push({
          epNum: outcome.epNum,
          real: outcome.honestLabel,
          sizeMB: Math.round(outcome.sizeMB),
        });
      }
    } else if (outcome.kind === "fail") {
      failed.push(outcome.epNum);
    } else {
      deferred.push({ epNum, reason: outcome.reason });
    }
    deps.onEpisode?.(outcome);
    // 8.51 : un épisode consomme ~2× sa taille en buffers — rendre la main
    // au kernel entre les épisodes.
    await enforceMemoryHeadroom(`nv batch E${String(epNum).padStart(2, "0")} done`);
  }

  updateJobStatus(
    batchJob.id,
    links.length > 0 ? "completed" : "failed",
    deferred.length > 0
      ? `Lot prêt (partiel — ${deferred.length} différé(s))`
      : links.length > 0
        ? "Batch download ready"
        : "No streams could be resolved",
  );

  return { jobId: batchJob.id, diskGuard, links, failed, deferred, qualityLies, totalMB };
}
