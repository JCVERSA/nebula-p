/**
 * nv — botserver.ts (9.51, audit 4.1/4.2/4.3) : serveur HTTP INTERNE du bot,
 * extrait de bot.ts pour être testable unitairement (dépendances INJECTÉES :
 * coffre, manifestes, jobs, log) — zéro changement de comportement.
 *
 *   - /api/health      : santé du bot enfant (supervisor) ;
 *   - /api/downloads   : file format dashboard (current/queued/recent/links) ;
 *   - /d/:token · /api/media/download/:token : COFFRE — TTL glissant, page
 *     de garde navigateur, ?dl=1 fichier brut, ?inline=true lecture,
 *     requêtes Range ;
 *   - /b/:id           : page publique d'un LOT (manifeste) ;
 *   - /t/:id           : VIGNETTE inline (9.57) — petit JPEG (≤ 320×320)
 *     dès que le pipeline photo 9.60 est injecté ; sinon octets bruts
 *     reniflés (compat 9.57) ; image de remplacement si l'affiche manque ;
 *     404 sinon.
 *   - /p/:id           : AFFICHE JPEG PLEINE (9.60, photo_url inline) —
 *     ≤ 800×1200, cible ≤ 1 Mo (max dur 5 Mo Bot API), rapport conservé ;
 *     id 16 hex strict, GET/HEAD.
 *
 * 4.3 : les flux de fichiers surveillent leur erreur — un fichier disparu en
 * plein stream COUPE proprement la connexion au lieu de la laisser pendre.
 */

import fs from "fs";
import http from "http";
import { batchPageNotFoundHtml, renderBatchPage, type BatchManifest } from "./batchpages.js";

/** Vue structurelle d'un job de lot (getAllBatchJobs du moteur). */
export interface DownloadJobView {
  id: string;
  animeTitle: string;
  season: string;
  status: string;
  totalEpisodes: number;
  episodes: Array<{ epNum: number; status: string; progressPercent: number; sizeMB?: number }>;
}

export interface TempRecordView {
  token: string;
  filename: string;
  filePath: string;
  mimeType: string;
  sizeBytes: number;
  downloadCount: number;
  expiresAt: number;
}

/**
 * 9.53 (User Manager) : vue d'un utilisateur pour le dashboard — rôle,
 * bannissement évalué, statistiques de fait, fichiers du coffre. Les champs
 * sont des FAITS observés (jamais de statistique fabriquée).
 */
export interface AdminUserView {
  tgId: number;
  role: "owner" | "subadmin" | "guest";
  firstName?: string;
  lastName?: string;
  username?: string;
  firstSeenAt: number;
  lastSeenAt: number;
  searches: number;
  downloads: number;
  episodes: number;
  banned: false | { kind: "temp" | "perm"; since: number; until?: number; reason?: string; by?: number };
  favorites: number;
  watch: number;
  tempFiles: { count: number; mb: number; active: number };
}

export interface UserManagerDeps {
  /** Liste complète (rôles résolus à chaud depuis l'ENV). */
  listUsers: () => AdminUserView[];
  /** Bannissement (temporaire avec expiration en minutes, ou permanent). */
  ban: (tgId: number, kind: "temp" | "perm", minutes: number | undefined, reason: string | undefined) => { ok: boolean; error?: string };
  unban: (tgId: number) => { ok: boolean; error?: string };
  /** Sous-administrateur on/off — durable dans nv/.env, effectif immédiatement. */
  subadmin: (tgId: number, on: boolean) => { ok: boolean; error?: string; count?: number };
  /** Suppression des DONNÉES PERSONNELLES (jamais les fichiers temporaires). */
  wipe: (tgId: number) => {
    ok: boolean;
    error?: string;
    report?: Record<string, unknown>;
  };
}

export interface BotServerDeps {
  mediaPort: number;
  publicUrl: string;
  /** VRAI accès média (compte le téléchargement, purge l'expiré). */
  getTempDownload: (token: string) => TempRecordView | null;
  /** TTL glissant : chaque téléchargement relance le délai. */
  touchTempDownload: (token: string) => boolean;
  getBatchManifest: (id: string) => BatchManifest | null;
  recentJobs: () => DownloadJobView[];
  listTempRecords: () => TempRecordView[];
  log: (message: string) => void;
  /** 9.53 : User Manager (proxifié par le superviseur DERRIÈRE sa session owner). */
  userManager?: UserManagerDeps;
  /**
   * 9.54 : envoi d'une ANNONCE via l'API Telegram du bot (le superviseur
   * délègue — jamais de second client Telegram côté superviseur). Retourne
   * ok=false avec la cause si l'envoi échoue.
   */
  sendAnnouncement?: (chatId: number, text: string) => Promise<{ ok: boolean; error?: string }>;
  /**
   * 9.57 : vignette inline par id (16 hex) — octets + content-type exacts,
   * ou null si l'id n'est pas enregistré (→ 404, pas de sondage). Injecté
   * depuis bot.ts (thumbs.ts) ; absent en tests → 404 propre.
   */
  getThumb?: (id: string) => Promise<{ buffer: Buffer; contentType: string } | null>;
  /**
   * 9.60 : média JPEG d'une affiche (plein + vignette + dimensions) par id
   * (16 hex) — injecté depuis bot.ts (thumbs.ts getPosterMedia) ; null si
   * l'id est inconnu (→ 404). Absent en tests → /t/ retombe sur getThumb
   * (compat 9.57) et /p/ répond 404 propre.
   */
  getPosterMedia?: (id: string) => Promise<{ full: Buffer; thumb: Buffer; width: number; height: number } | null>;
}

/** Lecture d'un corps JSON borné (16 Ko — des ids et des motifs, pas des fichiers). */
async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 16_384) return null;
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function adminError(res: http.ServerResponse, code: number, message: string): void {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ ok: false, error: message }));
}

function landingPage(record: { filename: string; sizeBytes: number; mimeType: string }): string {
  const sizeMB = (record.sizeBytes / 1048576).toFixed(1).replace(".", ",");
  const safe = String(record.filename).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const isVideo = String(record.mimeType || "").startsWith("video/");
  const playBtn = isVideo ? `<a class="play" href="?inline=true">▶️ Lire dans le navigateur</a>` : "";
  return `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${safe} — nv</title><style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0b0b0c;color:#f4f4f5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px}.card{background:#141416;border:1px solid #26262a;border-radius:14px;padding:36px;max-width:520px;width:100%;text-align:center}h1{color:#a2e3cb;font-size:20px;word-break:break-all;margin:0 0 6px}.meta{color:#a1a1aa;font-size:14px;margin-bottom:26px}a.btn{display:block;padding:14px;border-radius:10px;text-decoration:none;font-weight:600;font-size:16px;background:#a2e3cb;color:#0b0b0c}a.play{display:block;margin-top:12px;padding:12px;border-radius:10px;text-decoration:none;font-weight:600;background:#1e1e22;color:#a2e3cb;border:1px solid #26262a}</style></head><body><div class="card"><div style="font-size:44px">🎬</div><h1>${safe}</h1><p class="meta">${sizeMB} Mo · lien temporaire (30 min glissantes)</p><a class="btn" href="?dl=1">⬇️ Télécharger</a>${playBtn}</div></body></html>`;
}

function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * 4.3 (audit) : pipe avec surveillance d'erreur — un fichier supprimé en
 * plein stream termine la connexion au lieu de la laisser ouverte à vide.
 */
function pipeGuarded(filePath: string, res: http.ServerResponse, deps: BotServerDeps, start?: number, end?: number): void {
  const stream = fs.createReadStream(filePath, start != null ? { start, end } : undefined);
  stream.on("error", (err) => {
    deps.log(`flux média interrompu : ${String((err as Error)?.message || err)}`);
    res.destroy();
  });
  stream.pipe(res);
}

/**
 * 9.50 (Feature C) : page publique d'un LOT — un seul manifeste persisté,
 * chaque épisode REVALIDÉ au rendu (coffre vivant + fichier présent).
 * Aucune extension de TTL ici : la page ne touche pas les liens, elle les
 * liste. Id strictement validé (32 hex) — pas de sondage de chemins.
 */
function serveBatchPage(id: string, res: http.ServerResponse, deps: BotServerDeps): void {
  const manifest = deps.getBatchManifest(id);
  if (!manifest) {
    res.writeHead(404, { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-cache, no-store, must-revalidate" });
    res.end(batchPageNotFoundHtml());
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-cache, no-store, must-revalidate" });
  res.end(renderBatchPage(manifest, deps.publicUrl));
}

function serveToken(token: string, req: http.IncomingMessage, res: http.ServerResponse, deps: BotServerDeps): void {
  const record = deps.getTempDownload(token); // expire → nettoyage immédiat + null
  if (!record || !fs.existsSync(record.filePath)) {
    res.writeHead(410, { "content-type": "text/html; charset=utf-8" });
    res.end("<h1>⏳ Lien expiré</h1><p>Demande un nouveau téléchargement au bot.</p>");
    return;
  }
  // 8.83 : chaque téléchargement (GET/HEAD, ranges inclus) relance le TTL.
  deps.touchTempDownload(token);

  const url = new URL(req.url || "/", "http://local");
  const wantsDownload = url.searchParams.get("dl") !== null;
  const wantsInline = url.searchParams.get("inline") !== null;
  const wantsLanding =
    req.method === "GET" && !wantsDownload && !wantsInline && !req.headers.range && String(req.headers.accept || "").includes("text/html");
  if (wantsLanding) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(landingPage(record));
    return;
  }

  let fileSize = record.sizeBytes;
  try {
    fileSize = fs.statSync(record.filePath).size;
  } catch {}
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Type", record.mimeType || "video/mp4");
  res.setHeader("Cache-Control", "private, no-cache, no-store, must-revalidate");
  if (wantsDownload) res.setHeader("Content-Disposition", contentDisposition(record.filename));
  const range = req.headers.range;
  if (range) {
    const parts = range.replace("bytes=", "").split("-");
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    if (isNaN(start) || start >= fileSize || start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${fileSize}` });
      res.end();
      return;
    }
    res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${fileSize}`, "Content-Length": end - start + 1 });
    pipeGuarded(record.filePath, res, deps, start, end);
    return;
  }
  res.setHeader("Content-Length", fileSize);
  if (req.method === "HEAD") {
    res.writeHead(200);
    res.end();
    return;
  }
  res.writeHead(200);
  pipeGuarded(record.filePath, res, deps);
}

/** Démarre le serveur HTTP interne (127.0.0.1) et le rend. */
export function startBotServer(deps: BotServerDeps): http.Server {
  const server = http.createServer(async (req, res) => {
    try {
      await handleBotRequest(req, res, deps);
    } catch (err) {
      deps.log(`erreur serveur interne : ${String((err as Error)?.message || err)}`);
      if (!res.headersSent) adminError(res, 500, "Erreur interne du serveur du bot.");
      else res.destroy();
    }
  });

  async function handleBotRequest(req: http.IncomingMessage, res: http.ServerResponse, deps: BotServerDeps): Promise<void> {
    const url = new URL(req.url || "/", "http://local");
    if (url.pathname === "/api/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", app: "nv-bot", pid: process.pid, uptimeSeconds: Math.floor(process.uptime()) }));
      return;
    }
    if (url.pathname === "/api/downloads") {
      // Format dashboard : current/queued/recent/links (les jobs réels novabox).
      const jobs = deps.recentJobs();
      const running = jobs.find((j) => j.status === "downloading" || j.status === "packaging") ?? null;
      const current = running
        ? (() => {
            const ep = running.episodes.find((e) => e.status === "downloading") ?? running.episodes.find((e) => e.status === "pending");
            return ep
              ? { id: `${running.id}:${ep.epNum}`, label: `${running.animeTitle} — E${ep.epNum}`, state: "running", percent: ep.progressPercent }
              : null;
          })()
        : null;
      const queued = running
        ? running.episodes.filter((e) => e.status === "pending").map((e) => ({ id: `${running.id}:${e.epNum}`, label: `E${e.epNum}`, state: "queued" as const, percent: 0 }))
        : [];
      const recent = jobs.map((j) => ({
        id: j.id,
        label: `${j.animeTitle} — ${j.season} (${j.totalEpisodes} ép.)`,
        state: j.status === "completed" ? "done" : j.status === "failed" ? "failed" : "running",
        percent: Math.round((j.episodes.filter((e) => e.status === "completed").length / Math.max(1, j.totalEpisodes)) * 100),
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          current,
          queued,
          recent,
          links: deps.listTempRecords().map((l) => ({ filename: l.filename, expiresAt: l.expiresAt, downloadCount: l.downloadCount })),
        }),
      );
      return;
    }
    // 9.53 : User Manager — API ADMIN du bot enfant. Ce serveur écoute sur
    // 127.0.0.1 UNIQUEMENT ; le superviseur ne proxifie ces routes QUE derrière
    // sa session authentifiée (owner) — aucun accès public direct possible.
    if (url.pathname === "/api/users" && req.method === "GET") {
      if (!deps.userManager) {
        adminError(res, 503, "User Manager indisponible.");
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, users: deps.userManager.listUsers() }));
      return;
    }
    // 9.54 : annonce — le SUPERVISEUR (dashboard) délègue l'envoi ici : le bot
    // utilise SON client Telegram (api.sendMessage), jamais un second moteur.
    // Ce serveur écoute sur 127.0.0.1 uniquement ; le superviseur est le seul
    // appelant (route non exposée publiquement).
    if (url.pathname === "/api/announce" && req.method === "POST") {
      if (!deps.sendAnnouncement) {
        adminError(res, 503, "Envoi d'annonces indisponible.");
        return;
      }
      const body = await readJsonBody(req);
      const chatId = Math.floor(Number(body?.chatId));
      const text = String(body?.text || "");
      if (!Number.isFinite(chatId) || chatId <= 0) {
        adminError(res, 400, "Destinataire invalide (chatId numérique > 0).");
        return;
      }
      if (!text.trim() || text.length > 4000) {
        adminError(res, 400, "Texte requis (4000 caractères max).");
        return;
      }
      const result = await deps.sendAnnouncement(chatId, text);
      if (!result.ok) {
        adminError(res, 502, result.error || "Échec d'envoi Telegram.");
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/api/users/ban" && req.method === "POST") {
      if (!deps.userManager) {
        adminError(res, 503, "User Manager indisponible.");
        return;
      }
      const body = await readJsonBody(req);
      const tgId = Math.floor(Number(body?.tgId));
      const kind = body?.kind === "perm" ? "perm" : body?.kind === "temp" ? "temp" : null;
      const minutes = Number(body?.minutes);
      const reason = String(body?.reason || "").slice(0, 120) || undefined;
      if (!Number.isFinite(tgId) || tgId <= 0 || !kind) {
        adminError(res, 400, "Paramètres invalides (tgId numérique + kind temp|perm).");
        return;
      }
      if (kind === "temp" && (!Number.isFinite(minutes) || minutes <= 0)) {
        adminError(res, 400, "Bannissement temporaire : durée en minutes requise (> 0).");
        return;
      }
      const result = deps.userManager.ban(tgId, kind, Number.isFinite(minutes) && minutes > 0 ? minutes : undefined, reason);
      if (!result.ok) {
        adminError(res, 400, result.error || "Bannissement refusé.");
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, message: "Bannissement appliqué." }));
      return;
    }
    if (url.pathname === "/api/users/unban" && req.method === "POST") {
      if (!deps.userManager) {
        adminError(res, 503, "User Manager indisponible.");
        return;
      }
      const body = await readJsonBody(req);
      const tgId = Math.floor(Number(body?.tgId));
      if (!Number.isFinite(tgId) || tgId <= 0) {
        adminError(res, 400, "tgId invalide.");
        return;
      }
      const result = deps.userManager.unban(tgId);
      if (!result.ok) {
        adminError(res, 400, result.error || "Débannissement refusé.");
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, message: "Utilisateur débanni." }));
      return;
    }
    if (url.pathname === "/api/users/subadmin" && req.method === "POST") {
      if (!deps.userManager) {
        adminError(res, 503, "User Manager indisponible.");
        return;
      }
      const body = await readJsonBody(req);
      const tgId = Math.floor(Number(body?.tgId));
      const on = body?.on === true || body?.on === "true";
      if (!Number.isFinite(tgId) || tgId <= 0) {
        adminError(res, 400, "tgId invalide.");
        return;
      }
      const result = deps.userManager.subadmin(tgId, on);
      if (!result.ok) {
        adminError(res, 400, result.error || "Modification refusée.");
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, message: on ? "Sous-administrateur ajouté." : "Sous-administrateur retiré.", count: result.count ?? 0 }));
      return;
    }
    if (url.pathname === "/api/users/wipe" && req.method === "POST") {
      if (!deps.userManager) {
        adminError(res, 503, "User Manager indisponible.");
        return;
      }
      const body = await readJsonBody(req);
      const tgId = Math.floor(Number(body?.tgId));
      if (!Number.isFinite(tgId) || tgId <= 0) {
        adminError(res, 400, "tgId invalide.");
        return;
      }
      const result = deps.userManager.wipe(tgId);
      if (!result.ok) {
        adminError(res, 400, result.error || "Suppression refusée.");
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, message: "Données personnelles supprimées.", report: result.report }));
      return;
    }
    const media = /^\/(?:d|api\/media\/download)\/([0-9a-f]{16,64})$/.exec(url.pathname);
    if (media) {
      serveToken(media[1], req, res, deps);
      return;
    }
    // 9.50 : page de lot (manifeste — jamais un token média, alphanumérique
    // distinct ; les deux alphabets se recouvrent, les FONCTIONS diffèrent).
    const batch = /^\/b\/([0-9a-f]{16,64})$/.exec(url.pathname);
    if (batch) {
      serveBatchPage(batch[1], res, deps);
      return;
    }
    // 9.57 : vignette inline — PUBLIQUE (aucune donnée personnelle : des
    // affiches de catalogue). Telegram télécharge sans cookie ni session :
    // l'URL est https (domaine public Railway), le content-type exact est
    // reniflé dans les octets, le cache est long (les affiches changent
    // rarement). Id strictement validé — pas de sondage de chemins.
    // 9.57/9.60 : images inline PUBLIQUES — /t/ (vignette) et /p/ (affiche
    // photo pleine). Id 16 hex strict (pas de sondage), GET/HEAD seulement,
    // cache long, content-length exact. /t/ préfère la VIGNETTE JPEG du
    // pipeline 9.60 ; sans pipeline (tests) : octets bruts 9.57 (compat).
    const imageId = /^\/(?:t|p)\/([0-9a-f]{16})$/.exec(url.pathname);
    if (imageId) {
      const isPhoto = url.pathname.startsWith("/p/");
      if ((isPhoto || !deps.getThumb) && !deps.getPosterMedia) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "method not allowed" }));
        return;
      }
      let bytes: Buffer | null = null;
      let contentType = "image/jpeg";
      if (isPhoto) {
        bytes = (await deps.getPosterMedia?.(imageId[1]))?.full ?? null;
      } else if (deps.getPosterMedia) {
        // 9.60 : vignette JPEG du pipeline photo (production).
        bytes = (await deps.getPosterMedia(imageId[1]))?.thumb ?? null;
      } else {
        // compat 9.57 : octets bruts reniflés (tests, anciens câblages).
        const image = await deps.getThumb?.(imageId[1]);
        bytes = image?.buffer ?? null;
        contentType = image?.contentType || "image/jpeg";
      }
      if (!bytes) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      res.writeHead(200, {
        "content-type": contentType,
        "content-length": bytes.length,
        "cache-control": "public, max-age=604800", // 7 j — cache disque côté bot aligné
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      res.end(bytes);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  }

  server.listen(deps.mediaPort, "127.0.0.1", () => {
    deps.log(`HTTP interne prêt sur 127.0.0.1:${deps.mediaPort}`);
  });
  return server;
}
