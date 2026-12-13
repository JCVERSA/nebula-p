import http from "http";
import fs from "fs";
import { TelegramApi, TgButton, TgUpdate, inlineKeyboard } from "./tg.js";
import { isOwnerFrom } from "./access.js";
import { ensureNvDirs, nvEnvFile } from "./paths.js";
import { readNvEnv } from "./env.js";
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
  applyLanguagePolicy,
  parseEpisodes,
  searchAnime,
  wireSessionSeasons,
  type AnimeSession,
  type PolicySeason,
} from "./pipeline.js";
import {
  initNvDelivery,
  nvDeliveryStats,
  type NvEpisodeOutcome,
  nvPurge,
  nvRecentJobs,
  runNvBatch,
} from "./delivery.js";
import { getTempDownload, listTempRecords, touchTempDownload } from "../../src/bot/tempDownloadManager.js";
import { collectMirrorQualityTracks } from "../../src/bot/services/animeStreamExtractor.js";
import { NV_MARK, NV_RULE, bar, cut, episodeList, epTag, esc, fmtMB, kv, pageSlice, qualityDot } from "./ui.js";
import { fetchAnimePoster } from "./poster.js";

/**
 * nv — BOT ENFANT (process séparé lancé par le superviseur).
 *
 * TOUT le système novabox du bot WhatsApp est réutilisé TEL QUEL (décision
 * owner 13/12) : recherche, saisons, langue (policy), épisodes, miroirs,
 * téléchargement, honnêteté qualité, cache, coffre de livraison, gardes
 * disque/RAM, jobs. Seule la COUCHE TÉLÉGRAM est écrite ici : boutons au lieu
 * de commandes .a, editMessageText au lieu d'éditions WhatsApp, livraison
 * immédiate du lien de CHAQUE épisode dès qu'il est prêt.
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

// Coffre + cache + sidecars : le système de livraison novabox, branché sur
// l'URL publique nv. Les liens livrés survivent aux crash (9.18uuu).
initNvDelivery(env.publicUrl);

const api = new TelegramApi(env.telegramToken);

// ─────────────────────────────────────────────────────────────────────────────
// Session : une vraie AnimeSession novabox par chat (ici : l'owner unique)
// ─────────────────────────────────────────────────────────────────────────────

interface NvChatSession {
  novabox?: AnimeSession;
  selected: Set<number>;
  total: number;
  awaitRange: boolean;
  /**
   * 9.24 (retour owner 13/12) : sonde des qualités RÉELLES de la source.
   * Terrain : « fausses résolutions affichées avant le téléchargement » —
   * l'écran proposait 480P/720P fixes alors que la source ne sert qu'un
   * flux (1080P). Le cache évite de re-sonder à chaque aller-retour.
   */
  qualityScan?: {
    key: string;
    at: number;
    labels: string[];
    sizesMB: Record<string, number>;
    hosts: string[];
  };
  /**
   * 9.25 (Premium Dark) : l'ÉCRAN VIVANT — un seul message par parcours,
   * édité en place (texte OU photo-fiche). Fini l'empilement de messages.
   */
  screen?: { messageId: number; kind: "text" | "photo" };
  /** Affiche de l'animé courant (URL, null = absente/vérifiée). */
  posterUrl?: string | null;
}

const sessions = new Map<number, NvChatSession>();
const sessionsOf = (chatId: number): NvChatSession => {
  let session = sessions.get(chatId);
  if (!session) {
    session = { selected: new Set(), total: 0, awaitRange: false };
    sessions.set(chatId, session);
  }
  return session;
};

function newNovaboxSession(animeTitle: string, animeUrl: string): AnimeSession {
  return {
    step: "select_anime",
    source: "as",
    animeTitle,
    animeUrl,
    languages: [],
    seasons: [],
    timer: null,
  } as AnimeSession;
}

const langFlag = (lang: string | undefined): string =>
  String(lang).toUpperCase() === "VF" ? "🇫🇷 VF" : "🇯🇵 VOSTFR";

const truncate = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// ─────────────────────────────────────────────────────────────────────────────
// Rendu des écrans (boutons + retours contextuels)
// ─────────────────────────────────────────────────────────────────────────────

const closeRow: TgButton[] = [{ text: "✖ Fermer", callback_data: encodeCb({ scope: "cancel" }) }];

/**
 * 9.25 : ENVOIE l'écran vivant (un message unique par parcours) et le suit
 * en session — tous les écrans suivants l'ÉDITENT au lieu d'empiler.
 */
async function sendScreen(chatId: number, chat: NvChatSession, text: string, rows: TgButton[][]): Promise<number> {
  const message = await api.sendMessage(chatId, text, inlineKeyboard([...rows, closeRow]));
  chat.screen = { messageId: message.message_id, kind: "text" };
  return message.message_id;
}

/**
 * 9.25 : ÉDITE l'écran vivant — légende si c'est une fiche photo, texte
 * sinon. Si l'édition échoue (message trop ancien/supprimé), l'écran est
 * renvoyé proprement : jamais de parcours bloqué.
 */
async function editScreen(chatId: number, chat: NvChatSession, messageId: number, text: string, rows: TgButton[][]): Promise<void> {
  const keyboard = inlineKeyboard([...rows, closeRow]);
  if (chat.screen?.messageId === messageId && chat.screen.kind === "photo") {
    if (await api.editMessageCaption(chatId, messageId, text, keyboard)) return;
    await sendScreen(chatId, chat, text, rows);
    return;
  }
  if (await api.editMessageText(chatId, messageId, text, keyboard)) {
    chat.screen = { messageId, kind: "text" };
    return;
  }
  await sendScreen(chatId, chat, text, rows);
}

async function showMenu(chatId: number, chat: NvChatSession, messageId?: number): Promise<void> {
  const rows: TgButton[][] = [];
  if (env.publicUrl) rows.push([{ text: "📊 Dashboard", url: `${env.publicUrl}/` }]);
  rows.push([
    { text: "📥 File & liens", callback_data: encodeCb({ scope: "status" }) },
    { text: "🧹 Purge", callback_data: encodeCb({ scope: "purge" }) },
  ]);
  const text =
    `${NV_MARK} · <i>anime, en privé</i>\n\n` +
    `Tape le <b>nom d'un animé</b> — tout le reste est guidé.\n\n` +
    `🟣 VF par défaut, bascule VOSTFR en un clic\n` +
    `⚫ Sélection multiple · plages · lot\n` +
    `⚡ Chaque épisode livré dès qu'il est prêt\n` +
    `⚖️ Qualité réelle vérifiée sur le fichier`;
  if (messageId) await editScreen(chatId, chat, messageId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
}

// ─────────────────────────────────────────────────────────────────────────────
// Flux : recherche → anime → (policy langue) → saisons → épisodes → qualité
// ─────────────────────────────────────────────────────────────────────────────

async function startSearch(chatId: number, query: string): Promise<void> {
  const chat = sessionsOf(chatId);
  chat.selected.clear();
  const q = truncate(query, 60);
  const probeText = `${NV_MARK} 🔎 Recherche <b>« ${esc(q)} »</b>…`;
  // 9.25 : la recherche n'empile PLUS de messages — l'ancien écran devient
  // la sonde, puis est édité en résultats (fiche photo y compris).
  if (chat.screen?.kind === "photo") {
    const m = await api.sendMessage(chatId, probeText);
    await api.deleteMessage(chatId, chat.screen.messageId);
    chat.screen = { messageId: m.message_id, kind: "text" };
  } else if (chat.screen?.messageId) {
    const ok = await api.editMessageText(chatId, chat.screen.messageId, probeText, inlineKeyboard([closeRow]));
    if (!ok) {
      const m = await api.sendMessage(chatId, probeText);
      chat.screen = { messageId: m.message_id, kind: "text" };
    }
  } else {
    const m = await api.sendMessage(chatId, probeText);
    chat.screen = { messageId: m.message_id, kind: "text" };
  }
  const probeId = chat.screen.messageId;
  try {
    const results = await searchAnime(query);
    if (results.length === 0) {
      await editScreen(
        chatId,
        chat,
        probeId,
        `${NV_MARK} 🔎 <b>« ${esc(q)} »</b> — 0 titre\n\nVérifie l'orthographe ou essaie le <i>titre romaji</i>.`,
        [],
      );
      return;
    }
    if (results.length === 1) {
      await selectAnime(chatId, chat, { title: results[0].title, url: results[0].url });
      return;
    }
    const shown = Math.min(results.length, MAX_RESULT_BUTTONS);
    chat.novabox = {
      ...newNovaboxSession("", ""),
      userSearchQuery: query,
      searchResults: results.map((r: { title: string; subtitle: string; url: string }) => ({
        title: r.title,
        subtitle: r.subtitle,
        url: r.url,
      })),
    };
    // tgx-style : numéros clairs, deux par rangée, titres seuls (lisible).
    const buttons: TgButton[] = [];
    for (let i = 0; i < shown; i++) {
      const r = results[i];
      buttons.push({
        text: truncate(`${i + 1} ▸ ${r.title}`, 34),
        callback_data: encodeCb({ scope: "res", index: i }),
      });
    }
    const rows: TgButton[][] = [];
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    const extra =
      results.length > shown ? `\n<i>+${results.length - shown} autres — affine ta recherche.</i>` : "";
    await editScreen(
      chatId,
      chat,
      probeId,
      `${NV_MARK} 🔎 <b>« ${esc(q)} »</b> — ${results.length} titres\n<i>Choisis ton animé :</i>${extra}`,
      rows,
    );
  } catch (e: any) {
    await editScreen(
      chatId,
      chat,
      probeId,
      `${NV_MARK} ❌ Recherche impossible\n<i>${esc(truncate(String(e?.message || e), 120))}</i>\nRéessaie — le catalogue est parfois capricieux.`,
      [[{ text: "◆ Menu", callback_data: encodeCb({ scope: "menu" }) }]],
    );
  }
}

async function selectAnime(
  chatId: number,
  chat: NvChatSession,
  chosen: { title: string; url: string },
): Promise<void> {
  const novabox = newNovaboxSession(chosen.title, chosen.url);
  novabox.userSearchQuery = chat.novabox?.userSearchQuery; // conservé pour « ⬅️ Résultats »
  chat.novabox = novabox;
  chat.selected.clear();
  chat.posterUrl = undefined;

  const waitText = `${NV_MARK} ⏳ <b>${esc(truncate(chosen.title, 60))}</b>\nAnalyse des saisons…`;
  if (chat.screen?.kind === "text" && chat.screen.messageId) {
    if (!(await api.editMessageText(chatId, chat.screen.messageId, waitText, inlineKeyboard([closeRow])))) {
      const m = await api.sendMessage(chatId, waitText);
      chat.screen = { messageId: m.message_id, kind: "text" };
    }
  } else {
    // pas d'écran (démarrage) ou fiche photo précédente → écran texte propre
    const m = await api.sendMessage(chatId, waitText);
    if (chat.screen?.kind === "photo") await api.deleteMessage(chatId, chat.screen.messageId);
    chat.screen = { messageId: m.message_id, kind: "text" };
  }
  const waitId = chat.screen.messageId;

  try {
    // 9.25 : l'affiche est chargée en PARALLÈLE de l'analyse des saisons
    // (elle ne ralentit jamais le parcours).
    const [result, poster] = await Promise.all([
      wireSessionSeasons(novabox, chosen, env.defaultLang),
      fetchAnimePoster(chosen.url),
    ]);
    chat.posterUrl = poster;
    if (result.status !== "ok") {
      await editScreen(
        chatId,
        chat,
        waitId,
        `${NV_MARK} ❌ <b>${esc(truncate(chosen.title, 40))}</b>\n${esc(
          truncate(String(result.message ?? "langue indisponible").replace(/\*/g, ""), 160),
        )}`,
        [[{ text: "⬅️ Recommencer", callback_data: encodeCb({ scope: "menu" }) }]],
      );
      return;
    }
    // Fiche photo : l'affiche existe → elle DEVIENT l'écran vivant (tout le
    // parcours suivant s'édite dans sa légende). Sinon l'écran texte reste.
    if (poster) {
      const photo = await api.sendPhotoUrl(chatId, poster, waitText);
      if (photo) {
        chat.screen = { messageId: photo.message_id, kind: "photo" };
        await api.deleteMessage(chatId, waitId);
      }
    }
    await showSeasons(chatId, chat, result.header ? result.header.replace(/\*/g, "") : undefined);
  } catch (e: any) {
    const target = chat.screen?.messageId ?? waitId;
    await editScreen(
      chatId,
      chat,
      target,
      `${NV_MARK} ❌ <b>${esc(truncate(chosen.title, 40))}</b>\nLecture impossible : ${esc(truncate(String(e?.message || e), 100))}`,
      [[{ text: "◆ Menu", callback_data: encodeCb({ scope: "menu" }) }]],
    );
  }
}

async function showSeasons(chatId: number, chat: NvChatSession, note?: string): Promise<void> {
  const novabox = chat.novabox;
  if (!novabox) return;
  const seasons = novabox.seasons ?? [];
  if (seasons.length === 0) {
    await api.sendMessage(chatId, "◆ ❌ Aucune saison trouvée pour ce titre.");
    return;
  }
  if (seasons.length === 1) {
    await selectSeason(chatId, chat, 0); // single-season : direct à la grille
    return;
  }
  // Fiche honnête : les langues RÉELLEMENT présentes dans le catalogue.
  const src = (novabox.sourceSeasons ?? []) as PolicySeason[];
  const langs = (["VF", "VOSTFR"] as const).filter((l) => src.some((x) => x.language === l));
  const buttons: TgButton[] = seasons.map((s: PolicySeason, i: number) => ({
    text: truncate(`▶ ${s.name}`, 20),
    callback_data: encodeCb({ scope: "sez", index: i }),
  }));
  const rows: TgButton[][] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  // Bascule de langue (policy locale — zéro requête, comme .a vf/.a vostfr).
  const other = (novabox.selectedLanguage || "").toUpperCase() === "VF" ? "VOSTFR" : "VF";
  const otherListed = src.some((s: PolicySeason) => s.language === other);
  rows.push([
    otherListed
      ? { text: `🔁 ${other === "VF" ? "🇫🇷 VF" : "🇯🇵 VOSTFR"}`, callback_data: encodeCb({ scope: "lang", lang: other as "VF" | "VOSTFR" }) }
      : { text: `🔎 ${other} (sonde)`, callback_data: encodeCb({ scope: "lang", lang: other as "VF" | "VOSTFR" }) },
    { text: "⬅️ Résultats", callback_data: encodeCb({ scope: "back", to: "res" }) },
  ]);
  const text =
    `${NV_MARK} <b>${esc(truncate(novabox.animeTitle, 50))}</b>\n` +
    `🎞 ${seasons.length} saison(s) · ${langs.map((l) => langFlag(l)).join(" · ") || "langues inconnues"}\n` +
    `${NV_RULE}\n` +
    `Version : <b>${langFlag(novabox.selectedLanguage)}</b> — choisis ta saison :` +
    (note ? `\nℹ️ ${esc(truncate(note, 120))}` : "");
  const targetId = chat.screen?.messageId;
  if (targetId) await editScreen(chatId, chat, targetId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
}

async function switchLang(chatId: number, chat: NvChatSession, lang: "VF" | "VOSTFR"): Promise<void> {
  const novabox = chat.novabox;
  if (!novabox || !(novabox.sourceSeasons as PolicySeason[] | undefined)?.length) return;
  const allSeasons = novabox.sourceSeasons as PolicySeason[];
  const targetId = chat.screen?.messageId;
  if (targetId) {
    await editScreen(chatId, chat, targetId, `${NV_MARK} 🔎 ${langFlag(lang)} — sondage de la langue…`, []);
  } else {
    await api.sendMessage(chatId, `🔎 ${lang}…`);
  }
  try {
    if (!allSeasons.some((s: PolicySeason) => s.language === lang)) {
      // Sonde des sous-chemins frères (9.23 — comme le bot WhatsApp au .a vf).
      const { enrichSamaSeasons } = await import("./pipeline.js");
      novabox.sourceSeasons = await enrichSamaSeasons(allSeasons, lang, novabox.animeUrl);
    }
    const result = applyLanguagePolicy(novabox.sourceSeasons as PolicySeason[], lang, novabox.source);
    if (result.status !== "ok") {
      if (targetId) {
        await editScreen(chatId, chat, targetId, `${NV_MARK} ❌ ${esc(result.message?.replace(/\*/g, "") ?? "langue indisponible")}`, [
          [{ text: "⬅️ Saisons", callback_data: encodeCb({ scope: "back", to: "sez" }) }],
        ]);
      } else {
        await api.sendMessage(chatId, `❌ ${result.message?.replace(/\*/g, "")}`);
      }
      return;
    }
    novabox.seasons = result.seasons as PolicySeason[];
    novabox.languages = (novabox.sourceSeasons as PolicySeason[])
      .map((s: PolicySeason) => s.language)
      .filter(Boolean) as string[];
    novabox.selectedLanguage = result.language;
    await showSeasons(chatId, chat, result.header ? result.header.replace(/\*/g, "") : undefined);
  } catch (e: any) {
    if (targetId) {
      await editScreen(chatId, chat, targetId, `${NV_MARK} ❌ Erreur langue : ${esc(truncate(String(e?.message || e), 100))}`, [
        [{ text: "⬅️ Saisons", callback_data: encodeCb({ scope: "back", to: "sez" }) }],
      ]);
    } else {
      await api.sendMessage(chatId, `❌ Erreur langue : ${truncate(String(e?.message || e), 100)}`);
    }
  }
}

async function selectSeason(chatId: number, chat: NvChatSession, index: number): Promise<void> {
  const novabox = chat.novabox;
  if (!novabox) return;
  const season = (novabox.seasons ?? [])[index] ?? (novabox.seasons ?? [])[0];
  if (!season) return;
  novabox.selectedSeason = season;
  chat.selected.clear();
  chat.awaitRange = false;
  const waitText =
    `${NV_MARK} ⏳ <b>${esc(truncate(novabox.animeTitle, 40))}</b>\n` +
    `📖 ${esc(truncate(season.name, 40))} — chargement des épisodes…`;
  const waitId = chat.screen?.messageId;
  if (waitId) await editScreen(chatId, chat, waitId, waitText, []);
  try {
    // 9.20 : la page saison porte les listes (epsJeton + api/lien.php) —
    // parseEpisodes de novabox gère tout, même l'URL episodes.js morte.
    const lists = await parseEpisodes(season.url + "episodes.js");
    novabox.episodes = lists;
    const total = Math.max(0, ...Object.values(lists ?? {}).map((arr) => arr?.length ?? 0));
    if (total === 0) {
      const text = `${NV_MARK} ❌ <b>${esc(truncate(novabox.animeTitle, 40))}</b>\n📖 ${esc(season.name)} — aucun épisode disponible.`;
      const rows = [[{ text: "⬅️ Saisons", callback_data: encodeCb({ scope: "back", to: "sez" }) }]];
      if (waitId) await editScreen(chatId, chat, waitId, text, rows);
      else await sendScreen(chatId, chat, text, rows);
      return;
    }
    chat.total = total;
    await showEpisodeGrid(chatId, chat, 0);
  } catch (e: any) {
    const text = `${NV_MARK} ❌ Erreur épisodes : ${esc(truncate(String(e?.message || e), 120))}`;
    const rows = [[{ text: "⬅️ Saisons", callback_data: encodeCb({ scope: "back", to: "sez" }) }]];
    if (waitId) await editScreen(chatId, chat, waitId, text, rows);
    else await sendScreen(chatId, chat, text, rows);
  }
}

async function showEpisodeGrid(chatId: number, chat: NvChatSession, page: number, messageId?: number): Promise<void> {
  const novabox = chat.novabox;
  if (!novabox) return;
  const total = chat.total;
  const pages = pageCountFor(total);
  const safePage = Math.max(0, Math.min(page, pages - 1));
  // Grille : contrat inchangé (30/page, 5 colonnes, 6 rangées — lisible mobile).
  const rows: TgButton[][] = episodeGridRows(total, safePage, chat.selected).map((row) =>
    row.map((label) => {
      const ep = Number(label.replace("✅", ""));
      return { text: label, callback_data: encodeCb({ scope: "ep", episode: ep }) };
    }),
  );
  const sel = chat.selected.size;
  const actions: TgButton[] = [];
  if (sel > 0) {
    actions.push({ text: `🟣 Lancer ${sel}`, callback_data: encodeCb({ scope: "go" }) });
    actions.push({ text: "✖ Vider", callback_data: encodeCb({ scope: "clr" }) });
  } else {
    actions.push({ text: "⚫ Tout", callback_data: encodeCb({ scope: "all" }) });
    actions.push({ text: "🔢 Plage", callback_data: encodeCb({ scope: "rng" }) });
  }
  rows.push(actions);
  const nav = paginationRow(total, safePage)
    .filter((b) => b.page >= 0)
    .map((b) => ({ text: b.label, callback_data: encodeCb({ scope: "pg", page: b.page }) }));
  if (nav.length > 0) rows.push(nav);
  rows.push([
    { text: "⬅️ Saisons", callback_data: encodeCb({ scope: "back", to: "sez" }) },
    { text: "🔁 Langue", callback_data: encodeCb({ scope: "back", to: "lang" }) },
  ]);
  // Compteur de sélection TOUJOURS visible : en-tête + bouton Lancer.
  const text =
    `${NV_MARK} <b>${esc(truncate(novabox.animeTitle, 40))}</b> · ${langFlag(novabox.selectedLanguage)}\n` +
    `📖 ${esc(novabox.selectedSeason?.name ?? "—")} · ${total} épisodes\n` +
    (sel > 0
      ? `☑ <b>${sel}</b> sélectionné(s) — ${sel <= 16 ? episodeList(Array.from(chat.selected)) : "sélection éparses"}\n`
      : "") +
    `<i>${pageSlice(total, safePage)} — tape aussi une liste : 1,3,5-8</i>`;
  const targetId = messageId ?? chat.screen?.messageId;
  if (targetId) await editScreen(chatId, chat, targetId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
}

async function showQualityScreen(chatId: number, chat: NvChatSession, messageId: number): Promise<void> {
  const novabox = chat.novabox;
  const sel = Array.from(chat.selected).sort((a, b) => a - b);
  if (sel.length === 0 || !novabox) {
    await api.editMessageText(chatId, messageId, "Aucun épisode sélectionné.");
    return;
  }
  const header =
    `${NV_MARK} <b>${esc(truncate(novabox.animeTitle, 40))}</b>\n` +
    `📖 ${esc(novabox.selectedSeason?.name ?? "—")} · ${langFlag(novabox.selectedLanguage)} · ${sel.length} ép.\n` +
    `☑ ${sel.length <= 16 ? episodeList(sel) : `${sel.length} épisodes`}\n` +
    `${NV_RULE}\n`;

  // 9.24 : les VRAIES résolutions de la source (sondées une fois, cachées
  // 10 min pour la saison/langue/épisode — l'aller-retour ne re-sonde pas).
  const cacheKey = `${novabox.selectedSeason?.name ?? ""}|${novabox.selectedLanguage ?? ""}|${sel[0]}`;
  const fresh = chat.qualityScan && chat.qualityScan.key === cacheKey && Date.now() - chat.qualityScan.at < 10 * 60_000;
  let scan = fresh ? chat.qualityScan : undefined;
  if (!scan) {
    await api.editMessageText(chatId, messageId, `${header}🔎 Inspection des flux réels de la source…`);
    const probed = await probeRealQualities(novabox, sel[0]);
    scan = { key: cacheKey, at: Date.now(), ...probed };
    chat.qualityScan = scan;
  }

  if (scan.labels.length > 0) {
    // Boutons = les qualités que la source SERT VRAIMENT (terrain 13/12 :
    // « un seul flux 1080P servi » → un seul bouton, étiquette honnête).
    const buttons = scan.labels.map((label) => {
      const size = scan!.sizesMB[label];
      const text = scan!.labels.length === 1
        ? `${qualityDot(label)} ${label}${size ? ` · ${fmtMB(size)}` : ""} (seul flux servi)`
        : `${qualityDot(label)} ${label}${size ? ` · ${fmtMB(size)}` : ""}`;
      return { text, callback_data: encodeCb({ scope: "dl", quality: label }) };
    });
    const rows: TgButton[][] = [];
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    rows.push([{ text: "⬅️ Épisodes", callback_data: encodeCb({ scope: "back", to: "grid" }) }]);
    const qualityText =
      scan.labels.length === 1
        ? `Qualité réelle de la source : <b>${scan.labels[0]}</b> — la source ne sert qu'UN flux pour cet épisode.\n<i>L'étiquette du fichier livré sera exacte.</i>`
        : `Qualités réellement servies par la source (sondées) :\n${scan.labels
            .map((l) => `${qualityDot(l)} <b>${l}</b>${scan!.sizesMB[l] ? ` — ~${fmtMB(scan!.sizesMB[l])}` : ""}`)
            .join("\n")}`;
    await editScreen(chatId, chat, messageId, `${header}Quelle qualité ?\n${qualityText}`, rows);
    return;
  }

  // Repli honnête : sonde muette (playlist protégée) — choix par défaut,
  // étiquette vérifiée sur le fichier livré (honnêteté 9.18xxx en aval).
  const first = env.defaultQuality === "720P" ? "720P" : "480P";
  const second = first === "480P" ? "720P" : "480P";
  const rows: TgButton[][] = [
    [
      { text: `${qualityDot(first)} ${first}${first === "480P" ? " (rapide)" : ""}`, callback_data: encodeCb({ scope: "dl", quality: first }) },
      { text: `${qualityDot(second)} ${second}`, callback_data: encodeCb({ scope: "dl", quality: second }) },
    ],
    [{ text: "⬅️ Épisodes", callback_data: encodeCb({ scope: "back", to: "grid" }) }],
  ];
  await editScreen(
    chatId,
    chat,
    messageId,
    `${header}Quelle qualité ?\n<i>⚠️ Qualités réelles non lisibles (playlist protégée) — l'étiquette est vérifiée sur le fichier livré, corrigée honnêtement si la source ment.</i>`,
    rows,
  );
}

/** Ordre novabox : rapides (480P/360P) d'abord, HD ensuite (9.21). */
const nvQualityRank = (label: string): number => {
  const order: Record<string, number> = { "480P": 1, "360P": 2, "720P": 3, "1080P": 4 };
  return order[label.toUpperCase()] || 5;
};

/**
 * 9.24 : sonde des qualités RÉELLEMENT servies par la source, pour le
 * PREMIER épisode sélectionné — exactement le flux WhatsApp (9.21 :
 * collectMirrorQualityTracks, union des pistes de tous les miroirs).
 * Échec de sonde → liste vide → l'écran garde le repli honnête.
 */
async function probeRealQualities(
  novobox: AnimeSession,
  firstEpisode: number,
): Promise<{ labels: string[]; sizesMB: Record<string, number>; hosts: string[] }> {
  const mirrorUrls: string[] = [];
  for (const listId of Object.keys(novobox.episodes || {}).map(Number)) {
    const url = novobox.episodes?.[listId]?.[firstEpisode - 1];
    if (url && !mirrorUrls.includes(url)) mirrorUrls.push(url);
  }
  if (mirrorUrls.length === 0) return { labels: [], sizesMB: {}, hosts: [] };
  try {
    const scan = await collectMirrorQualityTracks(mirrorUrls, {
      refererHint: novobox.selectedSeason?.url || undefined,
    });
    const labels: string[] = [];
    const sizesMB: Record<string, number> = {};
    for (const t of scan.tracks) {
      const label = (t.resolution || "").toUpperCase();
      if (!label || labels.includes(label)) continue;
      labels.push(label);
      if (t.fileSizeBytes) sizesMB[label] = Math.round(t.fileSizeBytes / (1024 * 1024));
    }
    labels.sort((a, b) => nvQualityRank(a) - nvQualityRank(b));
    if (labels.length > 0) {
      log(`sonde qualités réelles : ${labels.join(" / ")} (hôtes : ${scan.hosts.join(" + ") || "?"})`);
    }
    return { labels, sizesMB, hosts: scan.hosts };
  } catch (e: any) {
    console.warn(`[nv] sonde qualités réelles échouée : ${e?.message || e}`);
    return { labels: [], sizesMB: {}, hosts: [] };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Batch : le cœur novabox (delivery.ts) + livraison TÉLÉGRAM immédiate
// ─────────────────────────────────────────────────────────────────────────────

async function startBatch(chatId: number, chat: NvChatSession, quality: string, screenMessageId?: number): Promise<void> {
  const novabox = chat.novabox;
  const sel = Array.from(chat.selected).sort((a, b) => a - b);
  if (sel.length === 0 || !novabox || !novabox.episodes || !novabox.selectedSeason) return;
  const lang = novabox.selectedLanguage || "VOSTFR";
  const seasonTag = `S${(novabox.selectedSeason.name.match(/\d+/)?.[0] ?? "1").padStart(2, "0")}`;

  const header =
    `${NV_MARK} <b>${esc(truncate(novabox.animeTitle, 40))}</b>\n` +
    `📖 ${esc(novabox.selectedSeason.name)} · ${langFlag(lang)} · ${qualityDot(quality)} ${quality} · ${sel.length} ép.`;
  // Carte de lot : message DÉDIÉ (le parcours garde son écran vivant).
  const message = await api.sendMessage(chatId, `${header}\n⚫ Lot de ${sel.length} épisodes — ⏳ préparation…`);
  const messageId = message.message_id;
  // L'écran qualité devient une confirmation (plus de double lancement).
  if (screenMessageId) {
    await editScreen(
      chatId,
      chat,
      screenMessageId,
      `${NV_MARK} ⏳ Lot lancé — ${sel.length} épisode(s) en file.\nLa progression suit sur la carte de lot ; chaque épisode arrive dès qu'il est prêt.`,
      [[{ text: "📊 Suivre", callback_data: encodeCb({ scope: "status" }) }]],
    );
  }

  let delivered = 0;
  const result = await runNvBatch(
    {
      animeTitle: novabox.animeTitle,
      seasonName: novabox.selectedSeason.name,
      seasonTag,
      lang,
      resolution: quality,
      episodeNumbers: sel,
      episodes: novabox.episodes,
    },
    {
      onProgress: (epNum, pct) => {
        void api.editMessageText(
          chatId,
          messageId,
          `${header}\n${bar(pct)} ${Math.round(pct)} % · ${epTag(epNum)} en cours\n✅ ${delivered} livré(s)`,
        );
      },
      onEpisode: (outcome) => {
        if (outcome.kind === "link") delivered += 1;
        void deliverOutcome(chatId, header, messageId, outcome);
      },
    },
  );

  if (!result.diskGuard.ok) {
    const advice =
      result.diskGuard.maxFits >= 1
        ? `Avec l'espace libre actuel, essaie plutôt ${result.diskGuard.maxFits} épisode(s) maximum.`
        : `Réessaie plus tard, quand de l'espace sera libéré.`;
    await api.editMessageText(
      chatId,
      messageId,
      `${header}\n⚠️ Espace disque insuffisant pour ce lot.\n💡 ${advice}\n🧹 /purge libère les anciens téléchargements.`,
    );
    return;
  }

  // Récapitulatif final (honnête — comme le récap novabox).
  const lines: string[] = [`${header} — <b>lot terminé</b>`, ""];
  lines.push(`✅ Livrés : <b>${result.links.length}/${sel.length}</b>`);
  if (result.qualityLies.length > 0) {
    const lies = result.qualityLies
      .map((q) => `${epTag(q.epNum)} → ${q.real} (${fmtMB(q.sizeMB)})`)
      .join(" · ");
    lines.push(`⚖️ Qualité réelle : ${lies}`);
  }
  if (result.deferred.length > 0) {
    lines.push(`⏸️ Différés : ${result.deferred.map((d) => epTag(d.epNum)).join(", ")} — ${result.deferred[0].reason}`);
  }
  if (result.failed.length > 0) {
    lines.push(`❌ Échoués : ${result.failed.map((n) => epTag(n)).join(", ")} — la source les refuse pour le moment.`);
  }
  lines.push(`🔗 Liens valables 30 min — chaque téléchargement relance le délai.`);
  await api.editMessageText(chatId, messageId, lines.join("\n"));

  chat.selected.clear();
  chat.awaitRange = false;
}

/** Livraison d'UN épisode : envoyée IMMÉDIATEMENT (le lien arrive dès qu'il est prêt). */
async function deliverOutcome(
  chatId: number,
  header: string,
  messageId: number,
  outcome: NvEpisodeOutcome,
): Promise<void> {
  if (outcome.kind === "link") {
    const tag = epTag(outcome.epNum);
    const honest = outcome.honestLabel ? `\n⚖️ Qualité réelle : <b>${outcome.honestLabel}</b> (étiquette corrigée)` : "";
    const prefix = outcome.fromCache ? "⚡" : "✅";
    if (/^https?:\/\//.test(outcome.downloadUrl)) {
      await api.sendMessage(
        chatId,
        `${prefix} <b>${tag}</b> · ${fmtMB(outcome.sizeMB)} · lien 30 min${honest}`,
        inlineKeyboard([
          [{ text: `⬇️ Télécharger ${tag}`, url: `${outcome.downloadUrl}${outcome.downloadUrl.includes("?") ? "&" : "?"}dl=1` }],
          [{ text: `▶️ Lire ${tag} en ligne`, url: `${outcome.downloadUrl}${outcome.downloadUrl.includes("?") ? "&" : "?"}inline=true` }],
        ]),
      );
    } else {
      // Pas d'URL publique : lien relatif inutilisable dans Telegram —
      // envoi direct si raisonnable, sinon message honnête.
      const sent = outcome.sizeMB <= 45 ? await trySendFile(chatId, outcome) : false;
      if (!sent) {
        await api.sendMessage(
          chatId,
          `⚠️ <b>${tag}</b> prêt (${fmtMB(outcome.sizeMB)}) mais sans URL publique : règle NV_PUBLIC_URL pour les liens.`,
        );
      }
    }
    return;
  }
  if (outcome.kind === "fail") {
    const tag = epTag(outcome.epNum);
    await api.sendMessage(chatId, `❌ <b>${tag}</b> échoué — ${esc(truncate(String(outcome.error), 120))}`);
    return;
  }
  // deferred : déjà compté dans le récap final.
  void header;
  void messageId;
}

async function trySendFile(chatId: number, outcome: { filename: string; downloadUrl: string; sizeMB: number }): Promise<boolean> {
  // Recherche du fichier via le coffre (le record est en mémoire).
  const token = outcome.downloadUrl.split("/").pop() || "";
  const record = getTempDownload(token);
  if (!record) return false;
  return api.sendDocument(chatId, record.filePath, outcome.filename);
}

// ─────────────────────────────────────────────────────────────────────────────
// État & purge (coffre novabox)
// ─────────────────────────────────────────────────────────────────────────────

async function showStatus(chatId: number, chat: NvChatSession, messageId?: number): Promise<void> {
  const stats = nvDeliveryStats();
  const jobs = nvRecentJobs();
  const lines: string[] = [`${NV_MARK} 📥 <b>File &amp; coffre</b>`, ""];
  const running = jobs.find((j) => j.status === "downloading" || j.status === "packaging");
  if (running) {
    const done = running.episodes.filter((e) => e.status === "completed").length;
    const pct = Math.round((done / Math.max(1, running.totalEpisodes)) * 100);
    lines.push(kv("▶️", `<b>${esc(cut(running.animeTitle, 30))}</b> · ${done}/${running.totalEpisodes} ép.`));
    lines.push(`${bar(pct)} ${pct} %`);
  } else {
    lines.push("▶️ Aucun lot en cours");
  }
  lines.push("");
  lines.push(kv("🔗", `Liens actifs : <b>${stats.links}</b> · 30 min glissantes`));
  lines.push(kv("💾", `Coffre : <b>${fmtMB(stats.totalMB)}</b>`));
  if (jobs.length > 0) {
    lines.push("", "<i>Derniers lots</i>");
    for (const job of jobs.slice(0, 3)) {
      const done = job.episodes.filter((e) => e.status === "completed").length;
      const state = job.status === "completed" ? "✅" : job.status === "failed" ? "❌" : "▶️";
      lines.push(`${state} ${esc(cut(job.animeTitle, 24))} · ${esc(job.season)} · ${done}/${job.totalEpisodes}`);
    }
  }
  const rows: TgButton[][] = [
    [{ text: "🔄 Actualiser", callback_data: encodeCb({ scope: "status" }) }],
    [
      { text: "🧹 Purger", callback_data: encodeCb({ scope: "purge" }) },
      { text: "◆ Menu", callback_data: encodeCb({ scope: "menu" }) },
    ],
  ];
  if (messageId) await editScreen(chatId, chat, messageId, lines.join("\n"), rows);
  else await sendScreen(chatId, chat, lines.join("\n"), rows);
}

async function showPurgeConfirm(chatId: number, chat: NvChatSession, messageId?: number): Promise<void> {
  const stats = nvDeliveryStats();
  const text =
    `${NV_MARK} 🧹 <b>Purge du coffre</b>\n\n` +
    `• ${stats.links} lien(s) actif(s) · ${fmtMB(stats.totalMB)} au coffre\n` +
    `• Un lot EN COURS n'est pas annulable (ses épisodes peuvent être différés).\n\n` +
    `<i>Immédiat et irréversible.</i>`;
  const rows: TgButton[][] = [
    [
      { text: "🔴 Purger maintenant", callback_data: encodeCb({ scope: "purge!" }) },
      { text: "Annuler", callback_data: encodeCb({ scope: "cancel" }) },
    ],
  ];
  if (messageId) await editScreen(chatId, chat, messageId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
}

async function runPurge(chatId: number, chat: NvChatSession, messageId: number): Promise<void> {
  const result = nvPurge();
  await api.editMessageText(
    chatId,
    messageId,
    `${NV_MARK} 🧹 <b>Purge effectuée</b>\n${fmtMB(result.freedMB)} libérés · ${result.deletedCount} élément(s) retiré(s).`,
  );
  chat.screen = undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Commandes & texte
// ─────────────────────────────────────────────────────────────────────────────

const BOT_COMMANDS: { command: string; description: string }[] = [
  { command: "start", description: "◆ Menu principal" },
  { command: "aide", description: "◆ Mode d'emploi" },
  { command: "etat", description: "◆ File, liens, disque" },
  { command: "purge", description: "◆ Vider le coffre et les liens" },
  { command: "annuler", description: "◆ Annuler la recherche en cours" },
  { command: "ping", description: "◆ Test" },
];

async function handleMessage(chatId: number, text: string): Promise<void> {
  const trimmed = text.trim();
  const chat = sessionsOf(chatId);
  const cmd = trimmed.split(/[\s@]/)[0].toLowerCase();

  if (cmd === "/start" || cmd === "/menu") {
    await showMenu(chatId, chat);
    return;
  }
  if (cmd === "/aide" || cmd === "/help") {
    await api.sendMessage(
      chatId,
      `${NV_MARK} <b>Mode d'emploi</b>\n\n` +
        `1️⃣ Écris le nom d'un animé — <b>VF par défaut</b>, bascule 🇯🇵 aux écrans saisons.\n` +
        `2️⃣ Choisis les épisodes dans la grille (sélection multiple, <b>Tout</b>, <b>Plage</b> 1-12).\n` +
        `3️⃣ Choisis la qualité — chaque épisode arrive <b>dès qu'il est prêt</b> (lien 30 min).\n` +
        `4️⃣ L'étiquette qualité est <b>vérifiée sur le fichier livré</b>, corrigée si la source ment.\n\n` +
        `Commandes : /etat · /purge · /annuler`,
    );
    return;
  }
  if (cmd === "/etat" || cmd === "/status") {
    await showStatus(chatId, chat);
    return;
  }
  if (cmd === "/purge") {
    await showPurgeConfirm(chatId, chat);
    return;
  }
  if (cmd === "/annuler" || cmd === "/cancel") {
    sessions.delete(chatId);
    await api.sendMessage(chatId, "◆ Annulé — le nom d'un animé suffit pour recommencer.");
    return;
  }
  if (cmd === "/ping") {
    await api.sendMessage(chatId, "◆ pong");
    return;
  }
  if (trimmed.startsWith("/")) {
    await api.sendMessage(chatId, "◆ Commande inconnue — tape / pour la liste, ou envoie un nom d'animé.");
    return;
  }
  if (chat.awaitRange) {
    const episodes = parseEpisodeRange(trimmed, chat.total);
    if (episodes.length === 0) {
      await api.sendMessage(chatId, "◆ Plage incomprise — format : <b>1-12</b> ou <b>1,3,5-8</b> (ou /annuler).");
      return;
    }
    chat.selected = new Set(episodes);
    chat.awaitRange = false;
    await showEpisodeGrid(chatId, chat, 0);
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
  const chat = sessionsOf(chatId);
  try {
    switch (cb.scope) {
      case "res": {
        const results = chat.novabox?.searchResults ?? [];
        const chosen = results[cb.index];
        if (chosen) {
          await api.answerCallbackQuery(callbackId);
          await selectAnime(chatId, chat, { title: chosen.title, url: chosen.url });
        } else {
          await api.answerCallbackQuery(callbackId, "Résultat expiré — refais ta recherche");
        }
        return;
      }
      case "lang":
        await api.answerCallbackQuery(callbackId, `→ ${cb.lang}`);
        await switchLang(chatId, chat, cb.lang);
        return;
      case "sez":
        await api.answerCallbackQuery(callbackId);
        await selectSeason(chatId, chat, cb.index);
        return;
      case "pg":
        await api.answerCallbackQuery(callbackId);
        await showEpisodeGrid(chatId, chat, cb.page, messageId);
        return;
      case "ep": {
        const ep = cb.episode;
        if (chat.selected.has(ep)) {
          chat.selected.delete(ep);
          await api.answerCallbackQuery(callbackId, `E${ep} retiré`);
        } else {
          chat.selected.add(ep);
          await api.answerCallbackQuery(callbackId, `E${ep} sélectionné ✓`);
        }
        await showEpisodeGrid(chatId, chat, Math.floor((ep - 1) / 30), messageId);
        return;
      }
      case "all":
        for (let ep = 1; ep <= chat.total; ep++) chat.selected.add(ep);
        await api.answerCallbackQuery(callbackId, `${chat.total} épisodes sélectionnés`);
        await showEpisodeGrid(chatId, chat, 0, messageId);
        return;
      case "clr":
        chat.selected.clear();
        await api.answerCallbackQuery(callbackId, "Sélection vidée");
        await showEpisodeGrid(chatId, chat, 0, messageId);
        return;
      case "rng":
        chat.awaitRange = true;
        await api.answerCallbackQuery(callbackId, "Envoie la plage");
        await api.sendMessage(chatId, "🔢 Envoie la plage (ex : <b>1-12</b> ou <b>1,3,5-8</b>) — elle remplace la sélection :");
        return;
      case "go":
        await api.answerCallbackQuery(callbackId);
        await showQualityScreen(chatId, chat, messageId);
        return;
      case "dl":
        await api.answerCallbackQuery(callbackId, "Lot lancé");
        await startBatch(chatId, chat, cb.quality, messageId);
        return;
      case "back":
        await api.answerCallbackQuery(callbackId);
        if (cb.to === "res") {
          if ((chat.novabox?.searchResults ?? []).length > 1) await startSearch(chatId, chat.novabox?.userSearchQuery || "anime");
          else await showMenu(chatId, chat, messageId);
        } else if (cb.to === "lang" || cb.to === "sez") {
          await showSeasons(chatId, chat);
        } else {
          await showEpisodeGrid(chatId, chat, 0, messageId);
        }
        return;
      case "menu":
        await api.answerCallbackQuery(callbackId);
        await showMenu(chatId, chat, messageId);
        return;
      case "status":
        await api.answerCallbackQuery(callbackId);
        await showStatus(chatId, chat, messageId);
        return;
      case "purge":
        await api.answerCallbackQuery(callbackId);
        await showPurgeConfirm(chatId, chat, messageId);
        return;
      case "purge!":
        await api.answerCallbackQuery(callbackId, "Purge…");
        await runPurge(chatId, chat, messageId);
        return;
      case "cancel":
        sessions.delete(chatId);
        await api.editMessageText(chatId, messageId, "◆ Fermé — le nom d'un animé suffit pour relancer.");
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
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP interne : santé, file (dashboard) et COFFRE /api/media/download/<token>
// (portage du handler Nebula : TTL glissant, page de garde navigateur,
// ?dl=1 fichier brut, ?inline=true lecture, requêtes Range)
// ─────────────────────────────────────────────────────────────────────────────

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

function serveToken(token: string, req: http.IncomingMessage, res: http.ServerResponse): void {
  const record = getTempDownload(token); // expire → nettoyage immédiat + null
  if (!record || !fs.existsSync(record.filePath)) {
    res.writeHead(410, { "content-type": "text/html; charset=utf-8" });
    res.end("<h1>⏳ Lien expiré</h1><p>Demande un nouveau téléchargement au bot.</p>");
    return;
  }
  // 8.83 : chaque téléchargement (GET/HEAD, ranges inclus) relance le TTL.
  touchTempDownload(token);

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
    // Format dashboard : current/queued/recent/links (les jobs réels novabox).
    const jobs = nvRecentJobs();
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
        links: listTempRecords().map((l) => ({ filename: l.filename, expiresAt: l.expiresAt, downloadCount: l.downloadCount })),
      }),
    );
    return;
  }
  const media = /^\/(?:d|api\/media\/download)\/([0-9a-f]{16,64})$/.exec(url.pathname);
  if (media) {
    serveToken(media[1], req, res);
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(env.mediaPort, "127.0.0.1", () => {
  log(`HTTP interne prêt sur 127.0.0.1:${env.mediaPort}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// Boucle de polling (owner uniquement) — « ça ne crash jamais » :
// erreurs non capturées loggées, getMe en boucle (jamais d'exit).
// ─────────────────────────────────────────────────────────────────────────────

let stopping = false;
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
  log(`mode lien : ${env.publicUrl ? env.publicUrl : "envoi direct seul (< 45 Mo)"}`);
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
