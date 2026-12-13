import http from "http";
import fs from "fs";
import os from "os";
import path from "path";
import { TelegramApi, TgButton, TgUpdate, inlineKeyboard } from "./tg.js";
import { isOwnerFrom } from "./access.js";
import { ensureNvDirs, nvDownloadsDir, nvEnvFile } from "./paths.js";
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
  parseEpisodeRange,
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
 *   - Telegram : long polling, boutons inline, édition en place ;
 *   - bot PRIVÉ : seul NV_OWNER_ID est servi, silence pour les autres ;
 *   - P2 (retour owner 13/12, modèle Gozilla/FileToLink) : menu principal,
 *     commandes visibles au « / » (setMyCommands), VF PAR DÉFAUT
 *     (NV_DEFAULT_LANG), vraies infos (récap anime/saison/langue/épisodes à
 *     chaque écran), SÉLECTION MULTIPLE d'épisodes + plage « 1-12 »
 *     (batch), message batch unique avec progression, purge, état ;
 *   - HTTP interne (127.0.0.1:NV_MEDIA_PORT) : /api/health, /api/downloads
 *     et /d/<token> — bouton ⬇️ = Content-Disposition attachment (VRAI
 *     téléchargement, pas un player), bouton ▶️ = lecture en ligne ;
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

// ─────────────────────────────────────────────────────────────────────────────
// Session (état de la conversation, par chat — ici : l'owner unique)
// ─────────────────────────────────────────────────────────────────────────────

interface NvSession {
  query: string;
  results: { title: string; subtitle?: string; url: string; language?: string | null }[];
  anime?: { title: string; url: string };
  seasons?: NvSeason[];
  lang?: "VF" | "VOSTFR";
  lists?: Record<number, string[]>;
  seasonLabel?: string;
  /** Épisodes cochés dans la grille (batch). */
  selected: Set<number>;
  /** Nombre total d'épisodes de la saison affichée. */
  total: number;
  /** Attend une saisie « 1-12 » (plage). */
  awaitRange: boolean;
}

const sessions = new Map<number, NvSession>();
const sessionsOf = (chatId: number): NvSession => {
  let session = sessions.get(chatId);
  if (!session) {
    session = { query: "", results: [], selected: new Set(), total: 0, awaitRange: false };
    sessions.set(chatId, session);
  }
  return session;
};

const langFlag = (lang: "VF" | "VOSTFR" | undefined): string =>
  lang === "VF" ? "🇫🇷 VF" : lang === "VOSTFR" ? "🇯🇵 VOSTFR" : "—";

// ─────────────────────────────────────────────────────────────────────────────
// Rendu des écrans — boutons + retours contextuels (P2 : « inline mal
// organisés » → chaque écran porte son contexte et son ⬅️ Retour)
// ─────────────────────────────────────────────────────────────────────────────

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const closeRow: TgButton[] = [{ text: "✖️ Fermer", callback_data: encodeCb({ scope: "cancel" }) }];

async function sendScreen(chatId: number, text: string, rows: TgButton[][]): Promise<void> {
  await api.sendMessage(chatId, text, inlineKeyboard([...rows, closeRow]));
}

async function editScreen(chatId: number, messageId: number, text: string, rows: TgButton[][]): Promise<void> {
  await api.editMessageText(chatId, messageId, text, inlineKeyboard([...rows, closeRow]));
}

/** Menu principal (modèle BotFather/Gozilla — /start et bouton 🏠). */
async function showMenu(chatId: number, messageId?: number): Promise<void> {
  const rows: TgButton[][] = [
    [{ text: "🔎 Rechercher un anime", callback_data: encodeCb({ scope: "cancel" }) }],
  ];
  if (env.publicUrl) {
    rows.push([{ text: "📊 Dashboard", url: `${env.publicUrl}/` }]);
  }
  rows.push([
    { text: "📥 État de la file", callback_data: encodeCb({ scope: "status" }) },
    { text: "🧹 Purger", callback_data: encodeCb({ scope: "purge" }) },
  ]);
  rows.push([{ text: "ℹ️ Aide", callback_data: encodeCb({ scope: "menu" }) }]);
  const text =
    `👋 <b>nv</b> — ton bot privé d'anime\n\n` +
    `Écris simplement le nom d'un anime (sans commande) — ou tape <b>/</b> pour voir les commandes.\n` +
    `Boutons ci-dessous pour le reste.`;
  if (messageId) await editScreen(chatId, messageId, text, rows);
  else await sendScreen(chatId, text, rows);
}

// ─────────────────────────────────────────────────────────────────────────────
// Étapes du flux : recherche → anime → langue (VF par défaut) → saison →
// grille (sélection multiple) → qualité → batch
// ─────────────────────────────────────────────────────────────────────────────

async function startSearch(chatId: number, query: string): Promise<void> {
  const session = sessionsOf(chatId);
  session.query = query;
  await api.sendMessage(chatId, `🔍 Recherche « ${truncate(query, 60)} »…`);
  try {
    const results = await searchAnime(query);
    session.results = results;
    if (results.length === 0) {
      await api.sendMessage(
        chatId,
        "❌ Aucun résultat. Vérifie l'orthographe ou essaie le titre romaji.",
      );
      return;
    }
    if (results.length === 1) {
      await selectAnime(chatId, 0);
      return;
    }
    // Vraies infos : sous-titre (langue/format) dans le libellé du bouton.
    const rows: TgButton[][] = [];
    for (let i = 0; i < Math.min(results.length, MAX_RESULT_BUTTONS); i++) {
      const r = results[i];
      const label = r.subtitle ? `${truncate(r.title, 28)} · ${truncate(r.subtitle, 14)}` : truncate(r.title, 42);
      rows.push([{ text: `🎬 ${label}`, callback_data: encodeCb({ scope: "res", index: i }) }]);
    }
    const extra =
      results.length > MAX_RESULT_BUTTONS ? `\n(+${results.length - MAX_RESULT_BUTTONS} autres — affine ta recherche)` : "";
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
  let seasons: NvSeason[] = [];
  try {
    seasons = await fetchSeasons(result.url);
  } catch (e: any) {
    await api.sendMessage(chatId, `❌ Impossible de lire la page de cet anime : ${truncate(String(e?.message || e), 100)}`);
    return;
  }
  if (seasons.length === 0) {
    await api.sendMessage(chatId, "❌ Aucune saison trouvée pour ce titre.");
    return;
  }
  session.seasons = seasons;

  // Parité novabox : la langue par défaut est prise telle quelle si le panneau
  // la liste (zéro requête supplémentaire). Sinon, écran de langue IMMÉDIAT —
  // la sonde des sous-chemins frères ne se fait qu'AU CLIC (comme le bot
  // WhatsApp : jamais de sonde silencieuse qui gèle l'écran 10×8 s).
  const def = env.defaultLang;
  const langs = new Set(
    seasons.map((s) => s.language).filter((l): l is "VF" | "VOSTFR" => l === "VF" || l === "VOSTFR"),
  );
  if (langs.has(def)) {
    session.lang = def;
    await showSeasons(chatId);
    return;
  }
  if (langs.size === 0) {
    await api.sendMessage(chatId, "❌ Aucune saison exploitable pour ce titre (ni VF ni VOSTFR).");
    return;
  }
  await showLangScreen(chatId);
}

/** Écran langue (novabox) : bouton sonde explicite — jamais de gel silencieux. */
async function showLangScreen(chatId: number, messageId?: number): Promise<void> {
  const session = sessionsOf(chatId);
  if (!session.anime || !session.seasons) return;
  const has = (l: "VF" | "VOSTFR") => session.seasons!.some((s) => s.language === l);
  const def = env.defaultLang;
  const rows: TgButton[][] = [
    [
      has("VF")
        ? { text: "🇫🇷 VF", callback_data: encodeCb({ scope: "lang", lang: "VF" }) }
        : { text: "🇫🇷 VF (sonde)", callback_data: encodeCb({ scope: "lang", lang: "VF" }) },
      has("VOSTFR")
        ? { text: "🇯🇵 VOSTFR", callback_data: encodeCb({ scope: "lang", lang: "VOSTFR" }) }
        : { text: "🇯🇵 VOSTFR (sonde)", callback_data: encodeCb({ scope: "lang", lang: "VOSTFR" }) },
    ],
  ];
  const title = session.anime.title ? truncate(session.anime.title, 50) : "Anime";
  const text = `🎬 <b>${title}</b> — quelle version ? (défaut : ${def === "VF" ? "🇫🇷 VF" : "🇯🇵 VOSTFR"})`;
  if (messageId) await editScreen(chatId, messageId, text, rows);
  else await sendScreen(chatId, text, rows);
}

/** Écran saisons (filtré sur session.lang) + bascule de langue. */
async function showSeasons(chatId: number, note?: string): Promise<void> {
  const session = sessionsOf(chatId);
  if (!session.anime || !session.seasons || !session.lang) return;
  const filtered = session.seasons.filter((s) => s.language === session.lang);
  if (filtered.length === 1) {
    await selectSeason(chatId, 0);
    return;
  }
  // Saisons par rangées de 2 (P2 : mieux organisé qu'une par ligne).
  const rows: TgButton[][] = [];
  let row: TgButton[] = [];
  for (let i = 0; i < filtered.length; i++) {
    row.push({ text: truncate(`📺 ${filtered[i].name}`, 18), callback_data: encodeCb({ scope: "sez", index: i }) });
    if (row.length === 2) {
      rows.push(row);
      row = [];
    }
  }
  if (row.length > 0) rows.push(row);
  // Bascule de langue si l'autre existe (sonde au clic).
  const other = session.lang === "VF" ? "VOSTFR" : "VF";
  const hasOther = session.seasons.some((s) => s.language === other);
  rows.push([
    hasOther
      ? { text: `🔁 ${other === "VF" ? "🇫🇷 VF" : "🇯🇵 VOSTFR"}`, callback_data: encodeCb({ scope: "lang", lang: other }) }
      : { text: `🔎 ${other} (sonde)`, callback_data: encodeCb({ scope: "lang", lang: other }) },
    { text: "⬅️ Résultats", callback_data: encodeCb({ scope: "back", to: "res" }) },
  ]);
  const vfOk = session.seasons.some((s) => s.language === "VF");
  const vostfrOk = session.seasons.some((s) => s.language === "VOSTFR");
  const header =
    `🎬 <b>${truncate(session.anime.title, 50)}</b>\n` +
    `${vfOk ? "🇫🇷 VF" : "🇫🇷 VF ✖"} · ${vostfrOk ? "🇯🇵 VOSTFR" : "🇯🇵 VOSTFR ✖"} — choisis la saison :` +
    (note ? `\n${note}` : "");
  await sendScreen(chatId, header, rows);
}

async function selectLang(chatId: number, lang: "VF" | "VOSTFR"): Promise<void> {
  const session = sessionsOf(chatId);
  if (!session.anime || !session.seasons) return;
  session.lang = lang;
  let seasons = session.seasons;
  if (!seasons.some((s) => s.language === lang)) {
    await api.sendMessage(chatId, `🔎 Sonde des saisons ${lang}…`);
    seasons = await enrichSamaSeasons(seasons, lang);
    session.seasons = seasons;
  }
  const filtered = seasons.filter((s) => s.language === lang);
  if (filtered.length === 0) {
    await api.sendMessage(chatId, `❌ ${lang} indisponible pour ce titre. Essaie l'autre langue.`);
    return;
  }
  await showSeasons(chatId);
}

async function selectSeason(chatId: number, index: number): Promise<void> {
  const session = sessionsOf(chatId);
  if (!session.anime || !session.seasons) return;
  const lang = session.lang;
  const filtered = (lang ? session.seasons.filter((s) => s.language === lang) : session.seasons) ?? [];
  const season = filtered[index] ?? filtered[0];
  if (!season) return;
  session.seasonLabel = season.name;
  session.selected.clear();
  session.awaitRange = false;
  await api.sendMessage(chatId, `📖 ${truncate(season.name, 40)} — chargement des épisodes…`);
  try {
    const lists = await fetchEpisodeLists(season.url);
    const total = Math.max(0, ...Object.values(lists).map((arr) => arr?.length ?? 0));
    if (total === 0) {
      await api.sendMessage(chatId, "❌ Aucun épisode disponible pour cette saison.");
      return;
    }
    session.lists = lists;
    session.total = total;
    await showEpisodeGrid(chatId, 0);
  } catch (e: any) {
    await api.sendMessage(chatId, `❌ Erreur épisodes : ${truncate(String(e?.message || e), 120)}`);
  }
}

/**
 * Grille d'épisodes avec SÉLECTION MULTIPLE : tap = cocher/décocher (✅),
 * rangées d'actions sous la grille (Lancer / Tout / Plage / Effacer).
 */
async function showEpisodeGrid(chatId: number, page: number, messageId?: number): Promise<void> {
  const session = sessionsOf(chatId);
  const total = session.total || Math.max(0, ...Object.values(session.lists ?? {}).map((arr) => arr?.length ?? 0));
  const pages = pageCountFor(total);
  const safePage = Math.max(0, Math.min(page, pages - 1));
  const rows: TgButton[][] = episodeGridRows(total, safePage, session.selected).map((row) =>
    row.map((label) => {
      const ep = Number(label.replace("✅", ""));
      return { text: label, callback_data: encodeCb({ scope: "ep", episode: ep }) };
    }),
  );
  // Rangée d'actions batch.
  const sel = session.selected.size;
  const actions: TgButton[] = [];
  if (sel > 0) {
    actions.push({ text: `⬇️ Lancer (${sel})`, callback_data: encodeCb({ scope: "go" }) });
    actions.push({ text: "🧹 Effacer", callback_data: encodeCb({ scope: "clr" }) });
  } else {
    actions.push({ text: "📦 Tout", callback_data: encodeCb({ scope: "all" }) });
    actions.push({ text: "🔢 Plage", callback_data: encodeCb({ scope: "rng" }) });
  }
  rows.push(actions);
  if (sel > 0) {
    rows.push([
      { text: "📦 Tout", callback_data: encodeCb({ scope: "all" }) },
      { text: "🔢 Plage", callback_data: encodeCb({ scope: "rng" }) },
    ]);
  }
  const nav = paginationRow(total, safePage)
    .filter((b) => b.page >= 0)
    .map((b) => ({ text: b.label, callback_data: encodeCb({ scope: "pg", page: b.page }) }));
  if (nav.length > 0) rows.push(nav);
  rows.push([
    { text: "⬅️ Saisons", callback_data: encodeCb({ scope: "back", to: "sez" }) },
    { text: "🔁 Langue", callback_data: encodeCb({ scope: "back", to: "lang" }) },
  ]);

  const title = session.anime?.title ? truncate(session.anime.title, 40) : "Anime";
  const text =
    `🎬 <b>${title}</b>\n` +
    `📖 ${session.seasonLabel ?? "—"} · ${langFlag(session.lang)} · ${total} épisodes\n` +
    (sel > 0 ? `☑️ ${sel} sélectionné(s) — tape les numéros puis <b>Lancer</b>` : `Tape les épisodes à télécharger`);
  if (session.awaitRange) {
    session.awaitRange = false;
    await api.sendMessage(chatId, "🔢 Envoie la plage (ex : <b>1-12</b> ou <b>1,3,5-8</b>) :");
    await sendScreen(chatId, text, rows);
    return;
  }
  if (messageId) await editScreen(chatId, messageId, text, rows);
  else await sendScreen(chatId, text, rows);
}

/** Écran qualité — UNE fois pour toute la sélection (batch). */
async function showQualityScreen(chatId: number, messageId: number): Promise<void> {
  const session = sessionsOf(chatId);
  const sel = Array.from(session.selected).sort((a, b) => a - b);
  if (sel.length === 0) {
    await api.editMessageText(chatId, messageId, "Aucun épisode sélectionné.");
    return;
  }
  const first = env.defaultQuality === "720P" ? "720P" : "480P";
  const second = first === "480P" ? "720P" : "480P";
  const rows: TgButton[][] = [
    [
      { text: `⚡ ${first}${first === "480P" ? " (rapide)" : ""}`, callback_data: encodeCb({ scope: "dl", quality: first }) },
      { text: `🎥 ${second}`, callback_data: encodeCb({ scope: "dl", quality: second }) },
    ],
    [{ text: "⬅️ Épisodes", callback_data: encodeCb({ scope: "back", to: "grid" }) }],
  ];
  const title = session.anime?.title ? truncate(session.anime.title, 40) : "Anime";
  const list = sel.length <= 12 ? sel.map((e) => `E${String(e).padStart(2, "0")}`).join(" · ") : `${sel.length} épisodes`;
  await editScreen(
    chatId,
    messageId,
    `🎬 <b>${title}</b>\n📖 ${session.seasonLabel ?? "—"} · ${langFlag(session.lang)}\n` +
      `☑️ ${list}\n\nQuelle qualité ?`,
    rows,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Téléchargement BATCH (file sérialisée + UN message récap édité en place)
// ─────────────────────────────────────────────────────────────────────────────

interface BatchLine {
  episode: number;
  state: "queue" | "run" | "done" | "sent" | "link" | "fail" | "heavy";
  text: string;
}

interface BatchCtx {
  chatId: number;
  messageId: number;
  header: string;
  lines: Map<number, BatchLine>;
  lastEdit: number;
  links: { episode: number; label: string; url: string }[];
  remaining: number;
}

const batches = new Map<number, BatchCtx>();

function batchRenderText(ctx: BatchCtx): string {
  const lines = Array.from(ctx.lines.values())
    .sort((a, b) => a.episode - b.episode)
    .map((l) => l.text);
  return `${ctx.header}\n${lines.join("\n")}`;
}

async function batchRender(ctx: BatchCtx, force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - ctx.lastEdit < 1200) return;
  ctx.lastEdit = now;
  await api.editMessageText(ctx.chatId, ctx.messageId, batchRenderText(ctx));
}

async function startBatch(chatId: number, quality: string): Promise<void> {
  const session = sessionsOf(chatId);
  const sel = Array.from(session.selected).sort((a, b) => a - b);
  if (sel.length === 0 || !session.lists || !session.anime) return;
  const lang = session.lang ?? "VOSTFR";
  const seasonTag = session.seasonLabel?.match(/\d+/)?.[0] ?? "1";
  const title = truncate(session.anime.title, 40);
  const header =
    `📦 <b>${title}</b>\n` +
    `📖 ${session.seasonLabel ?? "—"} · ${langFlag(lang)} · ${quality} · ${sel.length} épisode(s)`;

  const message = await api.sendMessage(chatId, `${header}\n⏳ mise en file…`);
  const ctx: BatchCtx = {
    chatId,
    messageId: message.message_id,
    header,
    lines: new Map(),
    lastEdit: 0,
    links: [],
    remaining: sel.length,
  };
  batches.set(chatId, ctx);
  for (const ep of sel) {
    ctx.lines.set(ep, { episode: ep, state: "queue", text: `⏳ E${String(ep).padStart(2, "0")}` });
  }
  await batchRender(ctx, true);

  for (const ep of sel) {
    const filename = buildEpisodeFilename(session.anime.title, lang, quality, `S${seasonTag.padStart(2, "0")}`, ep);
    const line = ctx.lines.get(ep)!;
    if (!mirrorsForEpisode(session.lists, ep).length) {
      line.state = "fail";
      line.text = `❌ E${String(ep).padStart(2, "0")} · aucun player`;
      ctx.remaining -= 1;
      await batchRender(ctx, true);
      continue;
    }
    queue.enqueue({
      id: `${chatId}:${ep}:${Date.now()}`,
      label: filename,
      run: async (report) => {
        line.state = "run";
        // Parité novabox (audit 8.50/8.51) : ne pas lancer un pipeline quand
        // la RAM du conteneur est tendue — l'OOM-killer tuait les batchs
        // entiers. On PAUSE et on réessaie au lieu de mourir.
        for (let guard = 0; guard < 6 && os.freemem() < 200 * 1048576; guard++) {
          log(`RAM tendue (${Math.round(os.freemem() / 1048576)} Mo libres) — pause 10 s (garde novabox 8.50)`);
          await new Promise((r) => setTimeout(r, 10_000));
        }
        let lastProgress = 0;
        const result = await downloadEpisode(session.lists ?? {}, ep, lang, filename, quality, (percent, bytesDone) => {
          report(percent, bytesDone ? `${(bytesDone / 1048576).toFixed(1)} Mo` : undefined);
          const now = Date.now();
          if (now - lastProgress > 1500 && percent < 100) {
            lastProgress = now;
            const filled = Math.round(percent / 10);
            const bar = "█".repeat(filled) + "░".repeat(10 - filled);
            line.text = `⏳ E${String(ep).padStart(2, "0")} · ${bar} ${Math.round(percent)} %`;
            void batchRender(ctx);
          }
        });
        const tag = `E${String(ep).padStart(2, "0")}`;
        const sizeMB = (result.sizeBytes / 1048576).toFixed(1).replace(".", ",");
        if (!result.ok) {
          line.state = "fail";
          line.text = `❌ ${tag} · échec (miroirs)`;
        } else {
          // Parité novabox : on n'uploade JAMAIS un gros fichier — la limite
          // Bot API (50 Mo) est contrôlée AVANT la lecture (sinon : minutes
          // perdues + pic RAM). <= 45 Mo → envoi direct, sinon lien.
          const directOk = result.sizeBytes > 0 && result.sizeBytes <= 45 * 1048576;
          const sent = directOk ? await api.sendDocument(chatId, result.filePath, filename) : false;
          if (sent) {
            line.state = "sent";
            line.text = `✅ ${tag} · ${sizeMB} Mo · envoyé ↑`;
          } else if (env.publicUrl) {
            const record = links.register(result.filePath, filename);
            line.state = "link";
            line.text = directOk ? `✅ ${tag} · ${sizeMB} Mo · lien 30 min` : `✅ ${tag} · ${sizeMB} Mo · lien (30 min)`;
            ctx.links.push({ episode: ep, label: `${tag} — ${sizeMB} Mo`, url: `${env.publicUrl}/d/${record.token}` });
          } else {
            line.state = "heavy";
            line.text = `⚠️ ${tag} · ${sizeMB} Mo · lien impossible sans NV_PUBLIC_URL`;
          }
        }
        ctx.remaining -= 1;
        await batchRender(ctx, true);
      },
    });
  }
  session.selected.clear();
  session.awaitRange = false;
}

/** Fin de batch : boutons des liens collectés (une fois la file vide). */
async function flushBatchLinks(chatId: number): Promise<void> {
  const ctx = batches.get(chatId);
  if (!ctx) return;
  const q = queue.list();
  const minePending = [...q.queued, q.current ?? { label: "" }].length;
  if (ctx.remaining > 0 || minePending > 0) return; // pas encore fini
  batches.delete(chatId);
  if (ctx.links.length === 0) return;
  const rows: TgButton[][] = ctx.links.map((l) => [{ text: `⬇️ ${l.label}`, url: l.url }]);
  await api.sendMessage(chatId, `🔗 Liens (30 min) :`, inlineKeyboard(rows));
}

// ─────────────────────────────────────────────────────────────────────────────
// État & purge
// ─────────────────────────────────────────────────────────────────────────────

function downloadsUsage(): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  try {
    for (const name of fs.readdirSync(nvDownloadsDir())) {
      try {
        const stat = fs.statSync(path.join(nvDownloadsDir(), name));
        if (stat.isFile()) {
          files++;
          bytes += stat.size;
        }
      } catch {}
    }
  } catch {}
  return { files, bytes };
}

const mo = (bytes: number): string => `${(bytes / 1048576).toFixed(1).replace(".", ",")} Mo`;

async function showStatus(chatId: number, messageId?: number): Promise<void> {
  const q = queue.list();
  const usage = downloadsUsage();
  const lines: string[] = ["📥 <b>État de nv</b>", ""];
  if (q.current) {
    lines.push(`▶️ En cours : <b>${truncate(q.current.label, 40)}</b> · ${q.current.percent}%`);
  } else {
    lines.push("▶️ Rien en cours");
  }
  lines.push(`⏳ En attente : ${q.queued.length}`);
  const done = q.recent.filter((r) => r.state === "done").length;
  const failed = q.recent.filter((r) => r.state === "failed").length;
  lines.push(`📜 Récents : ${done} ok / ${failed} échec(s)`);
  lines.push(`🔗 Liens actifs : ${links.size()} · 💾 Téléchargements : ${usage.files} fichier(s), ${mo(usage.bytes)}`);
  const rows: TgButton[][] = [
    [{ text: "🧹 Purger", callback_data: encodeCb({ scope: "purge" }) }],
    [{ text: "🏠 Menu", callback_data: encodeCb({ scope: "menu" }) }],
  ];
  if (messageId) await editScreen(chatId, messageId, lines.join("\n"), rows);
  else await sendScreen(chatId, lines.join("\n"), rows);
}

async function showPurgeConfirm(chatId: number, messageId?: number): Promise<void> {
  const usage = downloadsUsage();
  const text =
    `🧹 <b>Purger les téléchargements ?</b>\n\n` +
    `• ${usage.files} fichier(s) — ${mo(usage.bytes)}\n` +
    `• ${links.size()} lien(s) actif(s)\n` +
    `• ${queue.list().queued.length} tâche(s) en attente\n\n` +
    `⚠️ Un téléchargement EN COURS n'est pas annulable (il peut échouer).`;
  const rows: TgButton[][] = [
    [
      { text: "🗑 Oui, purger", callback_data: encodeCb({ scope: "purge!" }) },
      { text: "✖️ Non", callback_data: encodeCb({ scope: "cancel" }) },
    ],
  ];
  if (messageId) await editScreen(chatId, messageId, text, rows);
  else await sendScreen(chatId, text, rows);
}

async function runPurge(chatId: number, messageId: number): Promise<void> {
  const dropped = queue.clear();
  const linkResult = links.purgeAll();
  let freed = linkResult.freedBytes;
  // Fichiers restants du dossier downloads (envoyés direct > pas de lien).
  try {
    for (const name of fs.readdirSync(nvDownloadsDir())) {
      const file = path.join(nvDownloadsDir(), name);
      try {
        freed += fs.statSync(file).size;
        fs.unlinkSync(file);
      } catch {}
    }
  } catch {}
  await api.editMessageText(
    chatId,
    messageId,
    `🧹 <b>Purgé.</b>\n${mo(freed)} libérés · ${linkResult.links} lien(s) retiré(s) · ${dropped} tâche(s) annulée(s).`,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Commandes & texte (le « / » doit montrer les commandes — setMyCommands)
// ─────────────────────────────────────────────────────────────────────────────

const BOT_COMMANDS: { command: string; description: string }[] = [
  { command: "start", description: "🏠 Menu principal" },
  { command: "aide", description: "ℹ️ Comment utiliser nv" },
  { command: "etat", description: "📥 File, liens actifs, disque" },
  { command: "purge", description: "🧹 Vider téléchargements et liens" },
  { command: "annuler", description: "✖️ Annuler la recherche en cours" },
  { command: "ping", description: "🏓 Test" },
];

async function handleMessage(chatId: number, text: string): Promise<void> {
  const trimmed = text.trim();
  const session = sessionsOf(chatId);
  const cmd = trimmed.split(/[\s@]/)[0].toLowerCase(); // "/etat@bot" → "/etat"

  if (cmd === "/start" || cmd === "/menu") {
    await showMenu(chatId);
    return;
  }
  if (cmd === "/aide" || cmd === "/help") {
    await api.sendMessage(
      chatId,
      `ℹ️ <b>nv — mode d'emploi</b>\n\n` +
        `1. Écris le nom d'un anime — la <b>VF est par défaut</b> (bascule 🇯🇵 possible aux écrans saisons).\n` +
        `2. Tape les numéros d'épisodes dans la grille (sélection multiple), ou <b>Tout</b> / <b>Plage</b> (1-12).\n` +
        `3. Choisis la qualité — un message unique suit le batch (progression par épisode).\n` +
        `4. Fichiers &gt; 50 Mo : bouton ⬇️ = vrai téléchargement, valable 30 min.\n\n` +
        `Commandes : /etat (file) · /purge (nettoyage) · /annuler`,
    );
    return;
  }
  if (cmd === "/etat" || cmd === "/status") {
    await showStatus(chatId);
    return;
  }
  if (cmd === "/purge") {
    await showPurgeConfirm(chatId);
    return;
  }
  if (cmd === "/annuler" || cmd === "/cancel") {
    sessions.delete(chatId);
    await api.sendMessage(chatId, "✖️ Recherche annulée. Écris le nom d'un anime pour recommencer.");
    return;
  }
  if (cmd === "/ping") {
    await api.sendMessage(chatId, "🏓 pong");
    return;
  }
  if (trimmed.startsWith("/")) {
    await api.sendMessage(chatId, "Commande inconnue — tape / pour voir la liste, ou écris juste le nom d'un anime.");
    return;
  }
  // Plage en attente (batch) : « 1-12 », « 1,3,5-8 »…
  if (session.awaitRange) {
    const episodes = parseEpisodeRange(trimmed, session.total);
    if (episodes.length === 0) {
      await api.sendMessage(
        chatId,
        "🔢 Plage incomprise — format : <b>1-12</b> ou <b>1,3,5-8</b> (ou /annuler).",
      );
      return;
    }
    session.selected = new Set(episodes);
    session.awaitRange = false;
    await showEpisodeGrid(chatId, 0);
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
  const session = sessionsOf(chatId);
  try {
    switch (cb.scope) {
      case "res":
        await api.answerCallbackQuery(callbackId);
        await selectAnime(chatId, cb.index);
        return;
      case "lang":
        await api.answerCallbackQuery(callbackId, `→ ${cb.lang}`);
        await selectLang(chatId, cb.lang);
        return;
      case "sez":
        await api.answerCallbackQuery(callbackId);
        await selectSeason(chatId, cb.index);
        return;
      case "pg":
        await api.answerCallbackQuery(callbackId);
        await showEpisodeGrid(chatId, cb.page, messageId);
        return;
      case "ep": {
        const ep = cb.episode;
        if (session.selected.has(ep)) {
          session.selected.delete(ep);
          await api.answerCallbackQuery(callbackId, `E${ep} retiré`);
        } else {
          session.selected.add(ep);
          await api.answerCallbackQuery(callbackId, `E${ep} sélectionné ✓`);
        }
        await showEpisodeGrid(chatId, Math.floor((ep - 1) / 30), messageId);
        return;
      }
      case "all": {
        for (let ep = 1; ep <= session.total; ep++) session.selected.add(ep);
        await api.answerCallbackQuery(callbackId, `${session.total} épisodes sélectionnés`);
        await showEpisodeGrid(chatId, 0, messageId);
        return;
      }
      case "clr":
        session.selected.clear();
        await api.answerCallbackQuery(callbackId, "Sélection vidée");
        await showEpisodeGrid(chatId, 0, messageId);
        return;
      case "rng":
        session.awaitRange = true;
        await api.answerCallbackQuery(callbackId, "Envoie la plage");
        await api.sendMessage(chatId, "🔢 Envoie la plage (ex : <b>1-12</b> ou <b>1,3,5-8</b>) :");
        return;
      case "go":
        await api.answerCallbackQuery(callbackId);
        await showQualityScreen(chatId, messageId);
        return;
      case "dl":
        await api.answerCallbackQuery(callbackId, "Batch lancé");
        await startBatch(chatId, cb.quality);
        await flushBatchLinks(chatId);
        return;
      case "back":
        await api.answerCallbackQuery(callbackId);
        if (cb.to === "res") {
          if (session.results.length > 1) await startSearch(chatId, session.query || "anime");
          else await showMenu(chatId, messageId);
        } else if (cb.to === "lang") {
          session.lang = undefined;
          await showLangScreen(chatId, messageId);
        } else if (cb.to === "sez") {
          await showSeasons(chatId);
        } else if (cb.to === "grid") {
          await showEpisodeGrid(chatId, 0, messageId);
        }
        return;
      case "menu":
        await api.answerCallbackQuery(callbackId);
        await showMenu(chatId, messageId);
        return;
      case "status":
        await api.answerCallbackQuery(callbackId);
        await showStatus(chatId, messageId);
        return;
      case "purge":
        await api.answerCallbackQuery(callbackId);
        await showPurgeConfirm(chatId, messageId);
        return;
      case "purge!":
        await api.answerCallbackQuery(callbackId, "Purge…");
        await runPurge(chatId, messageId);
        return;
      case "cancel":
        sessions.delete(chatId);
        await api.editMessageText(chatId, messageId, "✖️ Fermé. Écris le nom d'un anime (ou /start).");
        return;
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
    await handleCallback(
      chatId,
      update.callback_query.message?.message_id ?? 0,
      update.callback_query.data,
      update.callback_query.id,
    );
    // Après chaque action, si un batch vient de se vider → boutons des liens.
    await flushBatchLinks(chatId);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP interne (santé + file + fichiers /d/<token>)
// ⬇️ = Content-Disposition attachment (VRAI téléchargement — terrain 13/12 :
// le bouton menait à un player), ▶️ = lecture en ligne (streaming range).
// ─────────────────────────────────────────────────────────────────────────────

function landingPage(record: { filename: string; sizeBytes: number }): string {
  const sizeMB = (record.sizeBytes / 1048576).toFixed(1).replace(".", ",");
  const safe = String(record.filename).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${safe} — nv</title><style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0b0b0c;color:#f4f4f5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px}.card{background:#141416;border:1px solid #26262a;border-radius:14px;padding:36px;max-width:520px;width:100%;text-align:center}h1{color:#a2e3cb;font-size:20px;word-break:break-all;margin:0 0 6px}.meta{color:#a1a1aa;font-size:14px;margin-bottom:26px}a.btn{display:block;padding:14px;border-radius:10px;text-decoration:none;font-weight:600;font-size:16px;background:#a2e3cb;color:#0b0b0c}a.play{display:block;margin-top:12px;padding:12px;border-radius:10px;text-decoration:none;font-weight:600;background:#1e1e22;color:#a2e3cb;border:1px solid #26262a}</style></head><body><div class="card"><div style="font-size:44px">🎬</div><h1>${safe}</h1><p class="meta">${sizeMB} Mo · lien temporaire</p><a class="btn" href="?dl=1">⬇️ Télécharger</a><a class="play" href="?play=1">▶️ Lire en ligne</a></div></body></html>`;
}

/** filename robuste pour Content-Disposition (ASCII + UTF-8 extended). */
function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function serveFile(token: string, req: http.IncomingMessage, res: http.ServerResponse): void {
  const record = links.touch(token);
  if (!record || !fs.existsSync(record.filePath)) {
    res.writeHead(410, { "content-type": "text/html; charset=utf-8" });
    res.end("<h1>⏳ Lien expiré</h1><p>Demande un nouveau téléchargement au bot.</p>");
    return;
  }
  const url = new URL(req.url || "/", "http://local");
  const wantsDownload = url.searchParams.get("dl") !== null;
  const wantsPlay = url.searchParams.get("play") !== null;
  const wantsLanding =
    req.method === "GET" && !wantsDownload && !wantsPlay && !req.headers.range && String(req.headers.accept || "").includes("text/html");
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
  // ⬇️ force le téléchargement (attachment) — ▶️ et streaming restent inline.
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
    res.end(
      JSON.stringify({ status: "ok", app: "nv-bot", pid: process.pid, uptimeSeconds: Math.floor(process.uptime()) }),
    );
    return;
  }
  if (url.pathname === "/api/downloads") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ...queue.list(),
        links: links.list().map((l) => ({ filename: l.filename, expiresAt: l.expiresAt, downloadCount: l.downloadCount })),
      }),
    );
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
// « ça ne crash jamais » (owner 13/12, parité bot WhatsApp) : toute erreur
// non capturée est LOGGÉE et le bot continue. Le superviseur reste le filet
// de sécurité ultime (exit → relance), mais on ne meurt plus d'un accident.
process.on("uncaughtException", (err) => {
  log(`erreur non capturée (ignorée, le bot continue) : ${err?.message || err}`);
});
process.on("unhandledRejection", (reason) => {
  log(`rejet non géré (ignoré, le bot continue) : ${String(reason)}`);
});
process.on("SIGTERM", () => {
  if (stopping) return;
  stopping = true;
  log("arrêt demandé (SIGTERM)");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
});

/**
 * getMe en boucle : une micro-coupure réseau ne doit JAMAIS tuer le bot
 * (terrain 13/12 : exit(1) sur un getMe passager → plantage visible).
 * Comportement du bot WhatsApp : on retente, indéfiniment, en décalant.
 */
async function connectForever(): Promise<void> {
  let delay = 3000;
  while (!stopping) {
    const me = await api.getMe().catch(() => null);
    if (me) {
      log(`bot Telegram connecté : @${me.username ?? "?"} (owner ${env.ownerId})`);
      return;
    }
    log(`getMe indisponible (jeton/réseau ?) — nouvel essai dans ${Math.round(delay / 1000)} s`);
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 60_000);
  }
}

async function main(): Promise<void> {
  await connectForever();
  log(`mode lien : ${env.publicUrl ? env.publicUrl : "envoi direct seul (liens pour les gros fichiers)"}`);
  // P2 : commandes visibles au « / » + menu ☰ (owner 13/12).
  await api.setMyCommands(BOT_COMMANDS);
  log(`commandes enregistrées (${BOT_COMMANDS.length})`);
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
