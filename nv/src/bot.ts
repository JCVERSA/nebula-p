import http from "http";
import fs from "fs";
import { TelegramApi, TgButton, TgUpdate, inlineKeyboard } from "./tg.js";
import { isOwnerFrom } from "./access.js";
import { ensureNvDirs, nvEnvFile } from "./paths.js";
import { readNvEnv } from "./env.js";
import { TempLinkStore } from "./links.js";
import { DownloadQueue } from "./queue.js";
import {
  MAX_RESULT_BUTTONS,
  decodeCb,
  encodeCb,
  episodeGridRows,
  pageCountFor,
  paginationRow,
} from "./cb.js";
import {
  NvSeason,
  buildEpisodeFilename,
  downloadEpisode,
  enrichSamaSeasons,
  fetchEpisodeLists,
  fetchSeasons,
  mirrorsForEpisode,
  searchAnime,
} from "./pipeline.js";

/**
 * nv — BOT ENFANT (process séparé lancé par le superviseur).
 *
 *   - Telegram : long polling, boutons inline, édition en place (pas de
 *     murs de texte — l'UX demandée) ;
 *   - bot PRIVÉ : seul NV_OWNER_ID est servi, silence pour les autres ;
 *   - HTTP interne (127.0.0.1:NV_MEDIA_PORT) : /api/health, /api/downloads
 *     (état de la file) et /d/<token> (fichiers + page de garde) — le
 *     superviseur proxifie ce port vers l'extérieur ;
 *   - pipeline : services NOVABOX de Nebula (feuilles), file sérialisée.
 */

const env = readNvEnv();
const log = (message: string) => console.log(`[nv] ${message}`);

if (!env.telegramToken) {
  console.error(`[nv] NV_TELEGRAM_TOKEN manquant — règle-le dans ${nvEnvFile()} puis relance.`);
  process.exit(1);
}
if (!env.ownerId) {
  console.error(`[nv] NV_OWNER_ID manquant — ton id Telegram (@userinfobot), dans ${nvEnvFile()}.`);
  process.exit(1);
}

ensureNvDirs();
if (env.samaDisabled) process.env.NEBULA_SAMA_DISABLED = "1";
if (env.voiranimeDisabled) process.env.NEBULA_VOIRANIME_DISABLED = "1";
if (env.animeProxy) process.env.NEBULA_ANIME_PROXY = env.animeProxy;

const api = new TelegramApi(env.telegramToken);
const links = new TempLinkStore(30 * 60_000);
links.startPurgeLoop();
const queue = new DownloadQueue();

interface NvSession {
  query: string;
  results: { title: string; subtitle?: string; url: string; language?: string | null }[];
  anime?: { title: string; url: string };
  seasons?: NvSeason[];
  lang?: "VF" | "VOSTFR";
  lists?: Record<number, string[]>;
  seasonLabel?: string;
}

const sessions = new Map<number, NvSession>();
const sessionsOf = (chatId: number): NvSession => {
  let session = sessions.get(chatId);
  if (!session) {
    session = { query: "", results: [] };
    sessions.set(chatId, session);
  }
  return session;
};

// ─────────────────────────────────────────────────────────────────────────────
// Rendu des écrans (boutons, message édité en place)
// ─────────────────────────────────────────────────────────────────────────────

const cancelRow: TgButton[] = [{ text: "✖️ Annuler", callback_data: encodeCb({ scope: "cancel" }) }];

async function sendScreen(chatId: number, text: string, rows: TgButton[][]): Promise<void> {
  await api.sendMessage(chatId, text, inlineKeyboard([...rows, cancelRow]));
}

async function editScreen(chatId: number, messageId: number, text: string, rows: TgButton[][]): Promise<void> {
  await api.editMessageText(chatId, messageId, text, inlineKeyboard([...rows, cancelRow]));
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// ─────────────────────────────────────────────────────────────────────────────
// Étapes du flux
// ─────────────────────────────────────────────────────────────────────────────

async function startSearch(chatId: number, query: string): Promise<void> {
  const session = sessionsOf(chatId);
  session.query = query;
  await api.sendMessage(chatId, `🔍 Recherche « ${truncate(query, 60)} »…`);
  try {
    const results = await searchAnime(query);
    session.results = results;
    if (results.length === 0) {
      await api.sendMessage(chatId, "❌ Aucun résultat. Vérifie l'orthographe ou essaie le titre romaji.");
      return;
    }
    if (results.length === 1) {
      await selectAnime(chatId, 0);
      return;
    }
    const rows: TgButton[][] = [];
    for (let i = 0; i < Math.min(results.length, MAX_RESULT_BUTTONS); i++) {
      rows.push([{ text: `🎬 ${truncate(results[i].title, 40)}`, callback_data: encodeCb({ scope: "res", index: i }) }]);
    }
    const extra = results.length > MAX_RESULT_BUTTONS ? `\n(+${results.length - MAX_RESULT_BUTTONS} autres — affine ta recherche)` : "";
    await sendScreen(chatId, `${results.length} résultat(s) — choisis :${extra}`, rows);
  } catch (e: any) {
    await api.sendMessage(chatId, `❌ Erreur de recherche : ${truncate(String(e?.message || e), 120)}`);
  }
}

async function selectAnime(chatId: number, index: number): Promise<void> {
  const session = sessionsOf(chatId);
  const result = session.results[index];
  if (!result) return;
  session.anime = { title: result.title, url: result.url };
  await api.sendMessage(chatId, `🎬 ${truncate(result.title, 60)} — analyse des saisons…`);
  const seasons = await fetchSeasons(result.url);
  if (seasons.length === 0) {
    await api.sendMessage(chatId, "❌ Aucune saison trouvée pour ce titre.");
    return;
  }
  session.seasons = seasons;
  const langs = new Set(seasons.map((s) => s.language).filter((l): l is "VF" | "VOSTFR" => l === "VF" || l === "VOSTFR"));
  if (langs.size === 1) {
    await selectLang(chatId, Array.from(langs)[0]);
    return;
  }
  const rows: TgButton[][] = [];
  for (const lang of ["VF", "VOSTFR"] as const) {
    const present = langs.has(lang);
    rows.push([
      {
        text: present ? (lang === "VF" ? "🇫🇷 VF" : "🇯🇵 VOSTFR") : lang === "VF" ? "🇫🇷 VF (sonde…)" : "🇯🇵 VOSTFR (sonde…)",
        callback_data: encodeCb({ scope: "lang", lang }),
      },
    ]);
  }
  await sendScreen(chatId, `📺 ${truncate(result.title, 50)} — quelle version ?`, rows);
}

async function selectLang(chatId: number, lang: "VF" | "VOSTFR"): Promise<void> {
  const session = sessionsOf(chatId);
  if (!session.anime || !session.seasons) return;
  session.lang = lang;
  let seasons = session.seasons;
  if (!seasons.some((s) => s.language === lang)) {
    await api.sendMessage(chatId, `🔎 Langue ${lang} absente du panneau — sonde des sous-chemins frères…`);
    seasons = await enrichSamaSeasons(seasons, lang);
    session.seasons = seasons;
  }
  const filtered = seasons.filter((s) => s.language === lang);
  if (filtered.length === 0) {
    await api.sendMessage(chatId, `❌ ${lang} indisponible pour ce titre. Essaie l'autre langue.`);
    return;
  }
  if (filtered.length === 1) {
    await selectSeason(chatId, 0);
    return;
  }
  const rows: TgButton[][] = [];
  for (let i = 0; i < filtered.length; i++) {
    rows.push([{ text: `📺 ${truncate(filtered[i].name, 40)}`, callback_data: encodeCb({ scope: "sez", index: i }) }]);
  }
  await sendScreen(chatId, `📺 ${truncate(session.anime.title, 50)} — ${lang} — choisis la saison :`, rows);
}

async function selectSeason(chatId: number, index: number): Promise<void> {
  const session = sessionsOf(chatId);
  if (!session.anime || !session.seasons) return;
  const lang = session.lang;
  const filtered = (lang ? session.seasons.filter((s) => s.language === lang) : session.seasons) ?? [];
  const season = filtered[index] ?? filtered[0];
  if (!season) return;
  session.seasonLabel = season.name;
  await api.sendMessage(chatId, `📖 ${truncate(season.name, 40)} — chargement des épisodes…`);
  try {
    const lists = await fetchEpisodeLists(season.url);
    const total = Math.max(0, ...Object.values(lists).map((arr) => arr?.length ?? 0));
    if (total === 0) {
      await api.sendMessage(chatId, "❌ Aucun épisode disponible pour cette saison.");
      return;
    }
    session.lists = lists;
    await showEpisodeGrid(chatId, 0, total);
  } catch (e: any) {
    await api.sendMessage(chatId, `❌ Erreur épisodes : ${truncate(String(e?.message || e), 120)}`);
  }
}

async function showEpisodeGrid(chatId: number, page: number, total?: number): Promise<void> {
  const session = sessionsOf(chatId);
  const episodeCount =
    total ?? Math.max(0, ...Object.values(session.lists ?? {}).map((arr) => arr?.length ?? 0));
  const pages = pageCountFor(episodeCount);
  const safePage = Math.max(0, Math.min(page, pages - 1));
  const rows: TgButton[][] = episodeGridRows(episodeCount, safePage).map((row) =>
    row.map((label) => ({ text: label, callback_data: encodeCb({ scope: "ep", episode: Number(label) }) })),
  );
  const nav = paginationRow(episodeCount, safePage)
    .filter((b) => b.page >= 0)
    .map((b) => ({ text: b.label, callback_data: encodeCb({ scope: "pg", page: b.page }) }));
  if (nav.length > 0) rows.push(nav);
  const title = session.anime?.title ? truncate(session.anime.title, 40) : "Anime";
  await sendScreen(chatId, `📖 ${title} — ${session.seasonLabel ?? ""} · ${episodeCount} ép. — choisis :`, rows);
}

async function selectEpisode(chatId: number, messageId: number, episode: number): Promise<void> {
  const session = sessionsOf(chatId);
  if (!session.lists || !session.anime) return;
  const rows: TgButton[][] = [
    [{ text: `⚡ 480P (rapide)`, callback_data: encodeCb({ scope: "dl", episode, quality: "480P" }) }],
    [{ text: `🎥 720P`, callback_data: encodeCb({ scope: "dl", episode, quality: "720P" }) }],
    [{ text: "⬅️ Épisodes", callback_data: encodeCb({ scope: "pg", page: 0 }) }],
  ];
  await editScreen(chatId, messageId, `⚙️ ${truncate(session.anime.title, 40)} — épisode ${episode} — qualité ?`, rows);
}

// ─────────────────────────────────────────────────────────────────────────────
// Téléchargement (file sérialisée + édition de progression)
// ─────────────────────────────────────────────────────────────────────────────

async function startDownload(chatId: number, messageId: number, episode: number, quality: string): Promise<void> {
  const session = sessionsOf(chatId);
  const mirrors = mirrorsForEpisode(session.lists ?? {}, episode);
  if (mirrors.length === 0) {
    await api.editMessageText(chatId, messageId, `❌ Épisode ${episode} : aucun player trouvé.`);
    return;
  }
  const lang = session.lang ?? "VOSTFR";
  const seasonTag = session.seasonLabel?.match(/\d+/)?.[0] ?? "1";
  const filename = buildEpisodeFilename(session.anime?.title ?? "anime", lang, quality, `S${seasonTag.padStart(2, "0")}`, episode);
  const position = queue.positionOf(`${chatId}:${episode}`) || queue.list().queued.length + 1;

  const taskId = `${chatId}:${episode}:${Date.now()}`;
  queue.enqueue({
    id: taskId,
    label: filename,
    run: async (report) => {
      let lastEdit = 0;
      await api.editMessageText(chatId, messageId, `⏳ <b>${filename}</b>\nEn file d'attente…`);
      const result = await downloadEpisode(mirrors, filename, quality, (percent, bytesDone) => {
        report(percent, bytesDone ? `${(bytesDone / 1048576).toFixed(1)} Mo` : undefined);
        const now = Date.now();
        if (now - lastEdit > 1500 && percent < 100) {
          lastEdit = now;
          const filled = Math.round(percent / 5);
          const bar = "█".repeat(filled) + "░".repeat(20 - filled);
          void api.editMessageText(chatId, messageId, `⏳ <b>${filename}</b>\n${bar} ${Math.round(percent)} %`);
        }
      });
      if (!result.ok) {
        await api.editMessageText(chatId, messageId, `❌ <b>${filename}</b>\nÉchec du téléchargement (tous les miroirs). Réessaie ou change d'épisode.`);
        return;
      }
      const sizeMB = (result.sizeBytes / 1048576).toFixed(1).replace(".", ",");
      const footer = `✅ <b>${filename}</b>\n${sizeMB} Mo · miroir ${result.hostName}`;
      const sent = await api.sendDocument(chatId, result.filePath, filename);
      if (sent) {
        await api.editMessageText(chatId, messageId, `${footer}\n📤 Fichier envoyé ci-dessus.`);
        return;
      }
      if (!env.publicUrl) {
        await api.editMessageText(
          chatId,
          messageId,
          `${footer}\n⚠️ Trop lourd pour l'envoi direct (> 50 Mo) et aucun NV_PUBLIC_URL réglé — demande le lien au dashboard.`,
        );
        return;
      }
      const record = links.register(result.filePath, filename);
      await api.editMessageText(chatId, messageId, footer, inlineKeyboard([
        [{ text: "⬇️ Télécharger (30 min)", url: `${env.publicUrl}/d/${record.token}` }],
        [{ text: "🔁 Nouvelle recherche", callback_data: encodeCb({ scope: "cancel" }) }],
      ]));
    },
  });
  void position;
}

// ─────────────────────────────────────────────────────────────────────────────
// Routage des updates
// ─────────────────────────────────────────────────────────────────────────────

async function handleMessage(chatId: number, text: string): Promise<void> {
  const trimmed = text.trim();
  if (trimmed.startsWith("/start")) {
    await api.sendMessage(
      chatId,
      "👋 <b>nv</b> — ton bot privé d'anime.\n\nÉcris simplement le nom d'un anime (sans commande) — le reste se fait aux boutons.\n/ping — tester",
    );
    return;
  }
  if (trimmed.startsWith("/ping")) {
    await api.sendMessage(chatId, "🏓 pong");
    return;
  }
  if (trimmed.startsWith("/")) {
    await api.sendMessage(chatId, "Commande inconnue — écris juste le nom d'un anime.");
    return;
  }
  await startSearch(chatId, trimmed.slice(0, 80));
}

async function handleCallback(chatId: number, messageId: number, data: string, callbackId: string): Promise<void> {
  const cb = decodeCb(data);
  if (!cb) {
    await api.answerCallbackQuery(callbackId);
    return;
  }
  try {
    switch (cb.scope) {
      case "res":
        await selectAnime(chatId, cb.index);
        break;
      case "lang":
        await selectLang(chatId, cb.lang);
        break;
      case "sez":
        await selectSeason(chatId, cb.index);
        break;
      case "pg":
        await showEpisodeGrid(chatId, cb.page);
        break;
      case "ep":
        await selectEpisode(chatId, messageId, cb.episode);
        break;
      case "dl":
        await api.answerCallbackQuery(callbackId, "Téléchargement lancé");
        await startDownload(chatId, messageId, cb.episode, cb.quality);
        return;
      case "cancel":
        sessions.delete(chatId);
        await api.editMessageText(chatId, messageId, "✖️ Annulé. Écris le nom d'un anime pour recommencer.");
        break;
    }
  } catch (e: any) {
    log(`erreur flux : ${String(e?.message || e)}`);
    await api.answerCallbackQuery(callbackId, "Erreur — réessaie");
  }
  await api.answerCallbackQuery(callbackId);
}

async function processUpdate(update: TgUpdate): Promise<void> {
  const fromId = update.message?.from?.id ?? update.callback_query?.from?.id;
  const chatId = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id;
  if (!isOwnerFrom(fromId, env.ownerId) || chatId == null) {
    if (fromId != null) log(`ignoré (non-owner ${fromId})`);
    return;
  }
  if (update.message?.text) {
    await handleMessage(chatId, update.message.text);
    return;
  }
  if (update.callback_query?.data) {
    await handleCallback(chatId, update.callback_query.message?.message_id ?? 0, update.callback_query.data, update.callback_query.id);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP interne (santé + file + fichiers /d/<token>)
// ─────────────────────────────────────────────────────────────────────────────

function landingPage(record: { filename: string; sizeBytes: number }): string {
  const sizeMB = (record.sizeBytes / 1048576).toFixed(1).replace(".", ",");
  const safe = String(record.filename).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${safe} — nv</title><style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0b0b0c;color:#f4f4f5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px}.card{background:#141416;border:1px solid #26262a;border-radius:14px;padding:36px;max-width:520px;width:100%;text-align:center}h1{color:#a2e3cb;font-size:20px;word-break:break-all;margin:0 0 6px}.meta{color:#a1a1aa;font-size:14px;margin-bottom:26px}a.btn{display:block;padding:14px;border-radius:10px;text-decoration:none;font-weight:600;font-size:16px;background:#a2e3cb;color:#0b0b0c}</style></head><body><div class="card"><div style="font-size:44px">🎬</div><h1>${safe}</h1><p class="meta">${sizeMB} Mo · lien temporaire</p><a class="btn" href="?dl=1">⬇️ Télécharger</a></div></body></html>`;
}

function serveFile(token: string, req: http.IncomingMessage, res: http.ServerResponse): void {
  const record = links.touch(token);
  if (!record || !fs.existsSync(record.filePath)) {
    res.writeHead(410, { "content-type": "text/html; charset=utf-8" });
    res.end("<h1>⏳ Lien expiré</h1><p>Demande un nouveau téléchargement au bot.</p>");
    return;
  }
  const wantsLanding =
    req.method === "GET" &&
    !req.headers.range &&
    String(req.headers.accept || "").includes("text/html") &&
    new URL(req.url || "/", "http://local").searchParams.get("dl") === null;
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
    fs.createReadStream(record.filePath, { start, end }).pipe(res);
    return;
  }
  res.setHeader("Content-Length", fileSize);
  if (req.method === "HEAD") {
    res.writeHead(200);
    res.end();
    return;
  }
  res.writeHead(200);
  fs.createReadStream(record.filePath).pipe(res);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://local");
  if (url.pathname === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", app: "nv-bot", pid: process.pid, uptimeSeconds: Math.floor(process.uptime()) }));
    return;
  }
  if (url.pathname === "/api/downloads") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...queue.list(), links: links.list().map((l) => ({ filename: l.filename, expiresAt: l.expiresAt, downloadCount: l.downloadCount })) }));
    return;
  }
  const media = /^\/(?:d|api\/media\/download)\/([0-9a-f]{16,64})$/.exec(url.pathname);
  if (media) {
    serveFile(media[1], req, res);
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(env.mediaPort, "127.0.0.1", () => {
  log(`HTTP interne prêt sur 127.0.0.1:${env.mediaPort}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// Boucle de polling (owner uniquement)
// ─────────────────────────────────────────────────────────────────────────────

let stopping = false;
process.on("SIGTERM", () => {
  if (stopping) return;
  stopping = true;
  log("arrêt demandé (SIGTERM)");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
});

async function main(): Promise<void> {
  const me = await api.getMe().catch(() => null);
  if (!me) {
    console.error("[nv] getMe a échoué — vérifie NV_TELEGRAM_TOKEN (le bot redémarre).");
    process.exit(1);
  }
  log(`bot Telegram connecté : @${me.username ?? "?"} (owner ${env.ownerId})`);
  log(`mode lien : ${env.publicUrl ? env.publicUrl : "envoi direct seul (< 50 Mo)"}`);
  while (!stopping) {
    const updates = await api.pollUpdates(25);
    for (const update of updates) {
      try {
        await processUpdate(update);
      } catch (e: any) {
        log(`erreur update : ${String(e?.message || e)}`);
      }
    }
  }
}

void main();
