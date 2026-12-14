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
 *   - /b/:id           : page publique d'un LOT (manifeste).
 *
 * 4.3 : les flux de fichiers surveillent leur erreur — un fichier disparu en
 * plein stream COUPE proprement la connexion au lieu de la laisser pendre.
 */

import fs from "fs";
import http from "http";
import { batchPageNotFoundHtml, renderBatchPage, type BatchManifest } from "./batchpages.js";

/** Vue structurelle d'un record du coffre (sans coupler au moteur). */
export interface TempRecordView {
  token: string;
  filename: string;
  filePath: string;
  mimeType: string;
  sizeBytes: number;
  downloadCount: number;
  expiresAt: number;
}

/** Vue structurelle d'un job de lot (getAllBatchJobs du moteur). */
export interface DownloadJobView {
  id: string;
  animeTitle: string;
  season: string;
  status: string;
  totalEpisodes: number;
  episodes: Array<{ epNum: number; status: string; progressPercent: number; sizeMB?: number }>;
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
  const server = http.createServer((req, res) => {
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
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  server.listen(deps.mediaPort, "127.0.0.1", () => {
    deps.log(`HTTP interne prêt sur 127.0.0.1:${deps.mediaPort}`);
  });
  return server;
}
