import fs from "fs";
import { createHash } from "crypto";
import {
  TelegramApi,
  TelegramError,
  TgButton,
  TgMessage,
  TgUpdate,
  hiddenReplyMarkup,
  inlineKeyboard,
  menuReplyMarkup,
  nextPollDelayMs,
} from "./tg.js";
import { isAdminFrom, isOwnerFrom, parseAuthorizedIds } from "./access.js";
import { ensureNvDirs, nvEnvFile } from "./paths.js";
import { readNvEnv, readNvEnvFile, writeNvEnvFile } from "./env.js";
import {
  banUser,
  bumpUserStats,
  isUserBanned,
  parseBanDuration,
  roleOf,
  touchUser,
  unbanUser,
  userViews,
  wipeUserPersonalData,
} from "./users.js";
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
  fillVoiranimePlayers,
  isVoiranimeEntryUrl,
  lastVoiranimeEpisodesFailure,
  parseEpisodes,
  parseLeadingSourceFlag,
  searchAnime,
  voiranimeEpisodes,
  voiranimeSelectableEpisodes,
  voiranimeSeasonLanguages,
  wireSessionSeasons,
  type AnimeSession,
  type PolicySeason,
} from "./pipeline.js";
import {
  initNvDelivery,
  nvDeliveryStats,
  type NvEpisodeOutcome,
  nvPurgeAll,
  nvPurgeOwnedBy,
  nvRecentJobs,
  runNvBatch,
} from "./delivery.js";
import {
  getLinkTtlMinutes,
  getTempDownload,
  listTempRecords,
  peekTempDownload,
  registerTempDownload,
  touchTempDownload,
} from "../../src/bot/tempDownloadManager.js";
import {
  collectMirrorQualityTracks,
  isVoeStyleUrl,
  resolveCanonicalQualityTrack,
} from "../../src/bot/services/animeStreamExtractor.js";
import { NV_MARK, NV_RULE, bar, cut, episodeList, epTag, esc, fmtMB, kv, pageSlice, qualityDot, watchStamp } from "./ui.js";
import { loadSettings, saveSettings, type NvSettings } from "./store.js";
import { fetchTrending, lastTrendsError, pickRandom, slugToTitle, type TrendEntry } from "./trends.js";
import { warmSamaCatalog } from "../../src/bot/services/animeSources.js";
import { buildInlineResults, inlineId, inlinePage, type InlineAnime } from "./inline.js";
import { getPosterMedia, getThumbBytes, posterPublicUrl, posterSizeFor, registerThumbSource, thumbPublicUrl } from "./thumbs.js";
import { cachedTgPhoto, ensureTgPhotoForAnime, storageConfigured } from "./tgmedia.js";
import {
  BASKET_MAX_ITEMS,
  BASKET_WINDOW_MS,
  TG_FILE_MAX_BYTES,
  attachmentOf,
  basketItemLabel,
  basketQuestionText,
  basketResultText,
  dedupeFileName,
  finalizeIncomingName,
  sniffFileType,
  type BasketItem,
  type BasketOutcome,
} from "./filelinks.js";
import os from "os";
import path from "path";
import { samaOrigin } from "../../src/bot/services/samaOrigin.js";
import {
  addWatch,
  applyTotals,
  checkWatchUpdates,
  findWatch,
  listWatch,
  countWatchOf,
  removeWatch,
  removeWatchOf,
  toggleWatchNotify,
  watchKey,
  type WatchEntry,
  type WatchUpdate,
  watchTickMs,
} from "./watchlist.js";
import {
  addFavorite,
  DEFAULT_FAV_FILTERS,
  favPage,
  filterFavorites,
  findFavorite,
  formatFromSeasonName,
  listFavorites,
  clearHistoryOf,
  deleteHistoryByAt,
  deleteHistoryItem,
  findDownloadByAt,
  findSearchByAt,
  findViewByAt,
  listDownloadHistory,
  listHistory,
  recordDownload,
  recordSearch,
  recordView,
  removeFavorite,
  countFavoritesOf,
  removeFavoritesOf,
  searchesOf,
  viewsOf,
  wipeHistoryOf,
  type FavFilters,
  type FavoriteEntry,
  type HistoryTab,
} from "./personal.js";
import { fetchAnimePoster } from "./poster.js";
import { parseDirectRequest, type DirectRequest } from "./directdl.js";
import { startBotServer } from "./botserver.js";
import {
  batchPageUrl,
  buildBatchManifest,
  episodeUrl,
  getBatchManifest,
  pruneBatchManifests,
  saveBatchManifest,
  shouldSendBatchPage,
  tokenOf,
} from "./batchpages.js";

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

let env = readNvEnv();
/**
 * 9.61 : clé du mapping des file_id Telegram — un file_id est PROPRE au
 * bot : le mapping ne se partage JAMAIS entre deux jetons. Hash court du
 * jeton (jamais le jeton lui-même dans un nom de fichier).
 */
const tgMediaBotKey = createHash("sha1").update(`bot:${env.telegramToken}`).digest("hex").slice(0, 12);
const log = (message: string) => console.log(`[nv] ${message}`);

// ─────────────────────────────────────────────────────────────────────────────
// 9.53 (multi-utilisateurs) : RÔLES résolus à chaud depuis nv/.env.
// refreshEnv() recharge le fichier quand son mtime change — un sous-admin
// ajouté/retiré (User Manager, `nv env`, éditeur du dashboard) devient
// effectif SANS redémarrage du bot. Seuls les rôles/bans sont concernés :
// token/ports restent lus au boot comme avant (redémarrage = ancien usage).
// ─────────────────────────────────────────────────────────────────────────────
let subAdminIds = parseAuthorizedIds(env.authorizedUsers, env.ownerId);
let envMtimeMs = 0;
try {
  envMtimeMs = fs.statSync(nvEnvFile()).mtimeMs;
} catch {}

function refreshEnv(): void {
  try {
    const mtime = fs.statSync(nvEnvFile()).mtimeMs;
    if (mtime === envMtimeMs) return;
    envMtimeMs = mtime;
    const next = readNvEnv();
    const nextSubs = parseAuthorizedIds(next.authorizedUsers, next.ownerId);
    const ownerChanged = next.ownerId !== env.ownerId;
    env = next;
    subAdminIds = nextSubs;
    log(`nv/.env rechargé à chaud${ownerChanged ? " (NV_OWNER_ID a changé — redémarre pour un effet complet)" : ""} : ${subAdminIds.length} sous-admin(s)`);
  } catch {
    // .env illisible/instantanément absent : on garde l'état courant (sûr).
  }
}

/** Rôle effectif du demandeur (owner/subadmin/guest — jamais stocké). */
const roleOfFrom = (fromId: number): "owner" | "subadmin" | "guest" => roleOf(fromId, env.ownerId, subAdminIds);
const isOwner = (fromId: number): boolean => isOwnerFrom(fromId, env.ownerId);
const isAdmin = (fromId: number): boolean => isAdminFrom(fromId, env.ownerId, subAdminIds);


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
// 9.44 : catalogue sans drapeau (as|va|jt) — lu dynamiquement par le moteur
// à chaque recherche (validation côté service : invalide → as + warn).
if (env.defaultAnimeSource) process.env.NEBULA_DEFAULT_ANIME_SOURCE = env.defaultAnimeSource;
if (env.animeProxy) process.env.NEBULA_ANIME_PROXY = env.animeProxy;

// Coffre + cache + sidecars : le système de livraison novabox, branché sur
// l'URL publique nv. Les liens livrés survivent aux crash (9.18uuu).
initNvDelivery(env.publicUrl);

const api = new TelegramApi(env.telegramToken);

/** 9.27 (phase 6) : @username du bot (getMe) — deep-links du mode inline. */
let botUsername = "";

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
    /** 9.63d : pourquoi la 720P est masquée (affiché sur l'écran qualité). */
    masked720?: string;
  };
  /**
   * 9.25 (Premium Dark) : l'ÉCRAN VIVANT — un seul message par parcours,
   * édité en place (texte OU photo-fiche). Fini l'empilement de messages.
   */
  screen?: { messageId: number; kind: "text" | "photo" };
  /** Affiche de l'animé courant (URL, null = absente/vérifiée). */
  posterUrl?: string | null;
  /**
   * 9.37 (P1) : un lot tourne pour ce chat (tâche de fond) — bloque le
   * lancement d'un second lot parallèle (même protections qu'avant, quand
   * la boucle bloquée rendait le double-lancement impossible).
   */
  batchInFlight?: boolean;
  /** 9.26 (phase 3) : fiche ouverte via 🎲 Random → bouton « autre pioche ». */
  randomPulse?: boolean;
  /** 9.51 (audit B9) : livraisons Telegram échouées du lot courant (recap honnête). */
  deliveryFailures?: number;
  /** Dernières pioches (évite de retomber sur le même animé). */
  lastRandomPicks: string[];
  /** 9.26 (phase 4) : liste de suivis rendue à l'écran (index des boutons). */
  watchSnapshot?: WatchEntry[];
  /** 9.32 (phase 3) : favoris — filtres + snapshot + recherche locale. */
  favFilters: FavFilters;
  favSnapshot?: FavoriteEntry[];
  favSearchQuery?: string;
  awaitFavSearch?: boolean;
  /** 9.32 (phase 7) : relance des épisodes échoués du dernier lot. */
  retryFailed?: { quality: string; episodes: number[] };
  /** Onglet d'historique affiché (les callbacks histdel/histclear le portent). */
  histTab?: HistoryTab;
  /**
   * 9.53 (multi-utilisateurs) : dernier usage de la session mémoire — le balayage
   * périodique retire les sessions INACTIVES (le bot étant désormais public, le
   * nombre de chats n'est plus borné par l'owner unique).
   */
  lastUsedAt?: number;
}

/**
 * 9.26 (phase 2) : paramètres runtime PERSISTANTS (nv/data/settings.json) —
 * l'owner change la langue par défaut et les notifications à chaud depuis
 * ⚙️ Paramètres, sans toucher nv/.env ni redémarrer.
 */
const rtConfig: NvSettings = loadSettings({ defaultLang: env.defaultLang, notify: true });

const sessions = new Map<number, NvChatSession>();
const sessionsOf = (chatId: number): NvChatSession => {
  let session = sessions.get(chatId);
  if (!session) {
    session = { selected: new Set(), total: 0, awaitRange: false, lastRandomPicks: [], favFilters: { ...DEFAULT_FAV_FILTERS } };
    sessions.set(chatId, session);
  }
  session.lastUsedAt = Date.now();
  return session;
};

/**
 * 9.53 : balayage des sessions mémoire inactives — le bot public voit un
 * nombre de chats non borné ; chaque session porte résultats/saisons/grille.
 * Une session sans lot en cours et inutilisée depuis 2 h est retirée (aucune
 * donnée persistante n'est touchée : favoris/suivis/historique vivent sur
 * disque, l'utilisateur repart d'un écran propre à son prochain message).
 */
const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;
function sweepIdleSessions(now = Date.now()): number {
  let removed = 0;
  for (const [chatId, session] of sessions) {
    if (session.batchInFlight) continue; // un lot vit dedans — jamais touché
    if (now - (session.lastUsedAt ?? now) > SESSION_IDLE_MS) {
      sessions.delete(chatId);
      removed += 1;
    }
  }
  return removed;
}
const sessionSweeper = setInterval(() => {
  const removed = sweepIdleSessions();
  if (removed > 0) log(`${removed} session(s) mémoire inutilisée(s) retirée(s)`);
}, 10 * 60_000);
sessionSweeper.unref();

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
  // 9.47 (terrain : « épisodes DLE : 11 » puis écran collé) : un écran de
  // NAVIGATION est ESSENTIEL — si la porte anti-flood le gèle, il part en
  // NOUVEAU message (sendScreen) au lieu de rester invisible. Les cartes de
  // progression, elles, restent droppables (débit préservé).
  if (chat.screen?.messageId === messageId && chat.screen.kind === "photo") {
    if (await api.editMessageCaption(chatId, messageId, text, keyboard, true)) return;
    await sendScreen(chatId, chat, text, rows);
    return;
  }
  if (await api.editMessageText(chatId, messageId, text, keyboard, true)) {
    chat.screen = { messageId, kind: "text" };
    return;
  }
  await sendScreen(chatId, chat, text, rows);
}

async function showMenu(chatId: number, chat: NvChatSession, messageId?: number, fromId?: number): Promise<void> {
  const rows: TgButton[][] = [];
  if (env.publicUrl) rows.push([{ text: "📊 Dashboard", url: `${env.publicUrl}/` }]);
  rows.push([
    { text: "📥 File & liens", callback_data: encodeCb({ scope: "status" }) },
    { text: "🧹 Purge", callback_data: encodeCb({ scope: "purge" }) },
  ]);
  // 9.53 : navigation administrative — visible des ADMIN uniquement (owner +
  // sous-admins) ; chaque action reste vérifiée côté serveur au callback.
  if (fromId != null && isAdmin(fromId)) {
    rows.push([
      { text: "👥 Utilisateurs", callback_data: encodeCb({ scope: "userlist" }) },
      { text: "📊 Statistiques", callback_data: encodeCb({ scope: "userstats" }) },
    ]);
  }
  // 9.27 : accès rapide au mode inline depuis le menu (écran inline).
  if (botUsername) {
    rows.push([{ text: `🔎 Mode Inline (@${truncate(botUsername, 20)})`, switch_inline_query: "" }]);
  }
  const text =
    `${NV_MARK} · <i>anime, en privé</i>\n\n` +
    `Tape le <b>nom d'un animé</b> — tout le reste est guidé.\n\n` +
    `🟣 VF par défaut, bascule VOSTFR en un clic\n` +
    `⚫ Sélection multiple · plages · lot\n` +
    `⚡ Chaque épisode livré dès qu'il est prêt\n` +
    `⚖️ Qualité réelle vérifiée sur le fichier`;
  if (messageId) {
    // Écran interactif (callback) : inline uniquement — editMessageText
    // n'accepte pas un clavier de réponse. Le clavier permanent reste posé.
    await editScreen(chatId, chat, messageId, text, rows);
  } else {
    // /start (message neuf) : on POSE le clavier permanent — c'est LUI le menu
    // principal (boutons toujours visibles, togglables par le bouton natif).
    await api.sendMessageWithReplyMarkup(chatId, text, menuReplyMarkup());
    chat.screen = undefined;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Flux : recherche → anime → (policy langue) → saisons → épisodes → qualité
// ─────────────────────────────────────────────────────────────────────────────

async function startSearch(chatId: number, query: string, fromId?: number): Promise<void> {
  const chat = sessionsOf(chatId);
  chat.selected.clear();
  chat.randomPulse = false;
  recordSearch(query, fromId); // 9.32/9.53 : historique personnel (borné, attribué)
  if (fromId) bumpUserStats(fromId, { searches: 1 });
  // 9.42 : drapeau de catalogue en tête (« va naruto ») — l'utilisateur
  // choisit LUI-MÊME l'autre catalogue quand le défaut est bloqué (le
  // mono-source 8.69 reste la règle : aucun repli automatique).
  const { source, rest } = parseLeadingSourceFlag(query);
  const q = truncate(rest, 60);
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
    const results = await searchAnime(rest, source);
    if (results.length === 0) {
      // 9.42 : la piste de l'autre catalogue est affichée (8.69 — le hint
      // existe en WhatsApp, l'UI nv en était privée).
      const altHint =
        source === "as" ? "\n💡 Autre catalogue : retape avec « va » devant le titre." : "";
      await editScreen(
        chatId,
        chat,
        probeId,
        `${NV_MARK} 🔎 <b>« ${esc(q)} »</b> — 0 titre\n\nVérifie l'orthographe ou essaie le <i>titre romaji</i>.${altHint}`,
        [],
      );
      return;
    }
    // 9.45 : la session est posée AVANT la sélection (résultat unique y
    // compris) et porte les résultats COMPLETS — langue et slug inclus :
    // le câblage va (wireSessionSeasons, branche DLE) s'en sert.
    chat.novabox = {
      ...newNovaboxSession("", ""),
      userSearchQuery: query,
      searchResults: results.map((r) => ({
        title: r.title,
        subtitle: r.subtitle,
        url: r.url,
        language: r.language ?? undefined,
        slug: r.slug,
      })),
    };
    if (results.length === 1) {
      await selectAnime(chatId, chat, { title: results[0].title, url: results[0].url }, undefined, undefined, fromId);
      return;
    }
    const shown = Math.min(results.length, MAX_RESULT_BUTTONS);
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
      `${NV_MARK} ❌ Recherche impossible\n<i>${esc(truncate(String(e?.message || e), 120))}</i>\nRéessaie — le catalogue est parfois capricieux.${
        source === "as"
          ? "\n💡 Autre catalogue : retape avec « va » devant le titre."
          : source === "va"
            ? "\n💡 Essaie aussi sans le « va » (catalogue par défaut)."
            : ""
      }`,
      [[{ text: "◆ Menu", callback_data: encodeCb({ scope: "menu" }) }]],
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 9.50 (Fast Track — Feature A) : téléchargement DIRECT en texte libre
// ─────────────────────────────────────────────────────────────────────────────

/** Titre normalisé pour la comparaison (casse, accents, ponctuation). */
const normTitle = (t: string): string =>
  String(t || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * Demande directe — résolution par les MÊMES mécanismes que le parcours
 * interactif : recherche réelle, câblage des saisons (wireSessionSeasons),
 * sélection de saison (selectSeason : chargement + grille), lancement
 * (startBatch : file, gardes, livraison, historique, page de lot).
 * Ambiguïtés → écrans EXISTANTS + note (jamais de choix silencieux).
 */
async function runDirectDownload(chatId: number, chat: NvChatSession, direct: DirectRequest, fromId?: number): Promise<void> {
  if (chat.batchInFlight) {
    await api.sendMessage(
      chatId,
      `${NV_MARK} ⏳ <b>Un lot est déjà en cours</b>\nAttends sa fin — les épisodes déjà livrés restent actifs.`,
    );
    return;
  }
  // Drapeau de catalogue en tête (« va Black Clover S1 EP106 ») — même règle
  // que la recherche (8.69/9.42 : mono-source, bascule manuelle).
  const { source, rest } = parseLeadingSourceFlag(direct.title);
  const title = truncate(rest, 60);
  const probeText =
    `${NV_MARK} ⚡ <b>Téléchargement direct</b>\n🔎 « ${esc(title)} » · ${direct.season ? `S${direct.season} · ` : ""}` +
    `E${direct.episode}${direct.quality ? ` · ${qualityDisplay(direct.quality)}` : ""}${direct.lang ? ` · ${direct.lang}` : ""} — recherche…`;
  // L'écran vivant devient la sonde (comme startSearch — un seul message).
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

  let results: Awaited<ReturnType<typeof searchAnime>>;
  try {
    results = await searchAnime(title, source);
  } catch (e: any) {
    await editScreen(
      chatId,
      chat,
      probeId,
      `${NV_MARK} ❌ Recherche impossible\n<i>${esc(truncate(String(e?.message || e), 120))}</i>\nRéessaie, ou navigue normalement (envoie juste le titre).`,
      [[{ text: "◆ Menu", callback_data: encodeCb({ scope: "menu" }) }]],
    );
    return;
  }
  if (results.length === 0) {
    const altHint = source === "as" ? "\n💡 Autre catalogue : retape avec « va » devant le titre." : "";
    await editScreen(
      chatId,
      chat,
      probeId,
      `${NV_MARK} ⚡ <b>« ${esc(title)} »</b> — 0 titre\nVérifie l'orthographe ou essaie le <i>titre romaji</i>.${altHint}`,
      [],
    );
    return;
  }

  // Résolution de l'animé : correspondance nette du titre → direct ; sinon
  // les résultats EXISTANTS + note (l'owner choisit, ensuite il reprend la
  // sélection d'épisode à la grille — jamais de choix silencieux).
  const wanted = normTitle(direct.title);
  const strong = results.filter((r) => {
    const n = normTitle(r.title);
    return n === wanted || n.replace(/\s/g, "").startsWith(wanted.replace(/\s/g, ""));
  });
  const chosen =
    strong.length === 1 ? strong[0] : results.length === 1 ? results[0] : undefined;

  if (!chosen) {
    chat.novabox = {
      ...newNovaboxSession("", ""),
      userSearchQuery: direct.title,
      searchResults: results.map((r) => ({
        title: r.title,
        subtitle: r.subtitle,
        url: r.url,
        language: r.language ?? undefined,
        slug: r.slug,
      })),
    };
    const shown = Math.min(results.length, MAX_RESULT_BUTTONS);
    const buttons: TgButton[] = [];
    for (let i = 0; i < shown; i++) {
      buttons.push({ text: truncate(`${i + 1} ▸ ${results[i].title}`, 34), callback_data: encodeCb({ scope: "res", index: i }) });
    }
    const rows: TgButton[][] = [];
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    await editScreen(
      chatId,
      chat,
      probeId,
      `${NV_MARK} ⚡ <b>« ${esc(title)} »</b> — ${results.length} titres proches\n<i>Plusieurs correspondent — choisis le bon, puis sélectionne E${direct.episode} à la grille :</i>`,
      rows,
    );
    return;
  }

  // Animé identifié → câblage complet (saisons, affiche, historique) puis
  // résolution saison/épisode/qualité sans écrans.
  await selectAnime(chatId, chat, chosen, direct.lang ?? rtConfig.defaultLang, direct, fromId);
}

/**
 * Suite de la demande directe, APRÈS le câblage de la session (fiche
 * affichée) : saison → épisode → qualité → startBatch (le lot réel, avec
 * toutes ses protections). Chaque ambiguïté retombe sur l'écran existant.
 */
async function continueDirectDownload(chatId: number, chat: NvChatSession, direct: DirectRequest, fromId?: number): Promise<void> {
  const novabox = chat.novabox;
  if (!novabox) return;
  const seasons = (novabox.seasons ?? []) as PolicySeason[];
  if (seasons.length === 0) {
    await api.sendMessage(chatId, `${NV_MARK} ❌ Aucune saison trouvée pour ce titre.`);
    return;
  }

  // Saison : demandée → correspondance nette ; absente → unique sinon choix.
  let seasonIndex = -1;
  if (direct.season != null) {
    seasonIndex = seasons.findIndex((x) => Number(String(x.name).match(/\d+/)?.[0] ?? -1) === direct.season);
    if (seasonIndex < 0) {
      await api.sendMessage(
        chatId,
        `${NV_MARK} ⚠️ Saison ${direct.season} introuvable — saisons réelles ci-dessous. Choisis-la, puis E${direct.episode} à la grille.`,
      );
      await showSeasons(chatId, chat);
      return;
    }
  } else if (seasons.length === 1) {
    seasonIndex = 0;
  } else {
    await api.sendMessage(
      chatId,
      `${NV_MARK} ℹ️ Ce titre a plusieurs saisons — choisis-la, puis sélectionne E${direct.episode} à la grille (ou retape avec <b>S2</b>).`,
    );
    await showSeasons(chatId, chat);
    return;
  }

  // Chargement des épisodes + grille (MÊME logique que le parcours interactif
  // — erreurs honnêtes incluses). La grille reste l'écran de secours.
  await selectSeason(chatId, chat, seasonIndex);
  const total = chat.total;
  if (direct.episode > total || direct.episode < 1) {
    await api.sendMessage(
      chatId,
      `${NV_MARK} ⚠️ E${direct.episode} indisponible — cette saison compte <b>${total}</b> épisode(s). Choisis dans la grille ci-dessus.`,
    );
    return;
  }
  chat.selected = new Set([direct.episode]);

  // Qualité : demandée → vérifiée contre les flux RÉELS de la source (sonde
  // 9.24, cache partagé) ; indisponible → annonce + écran qualité existant ;
  // absente → défaut CONFIGURÉ (env), jamais inventé.
  if (direct.quality) {
    const scan = await qualityScanFor(chat, novabox, direct.episode);
    // 9.63f : « 720PL » est valide dès que la 720P est servie (recette légère).
    const directQualityOk =
      scan.labels.includes(direct.quality) ||
      (direct.quality === "720PL" && scan.labels.includes("720P"));
    if (scan.labels.length > 0 && !directQualityOk) {
      await api.sendMessage(
        chatId,
        `${NV_MARK} ⚠️ <b>${qualityDisplay(direct.quality)}</b> indisponible pour cette source — réellement servies : <b>${scan.labels.join(
          ", ",
        )}</b>. Choisis :`,
      );
      const screenId = chat.screen?.messageId;
      if (screenId) await showQualityScreen(chatId, chat, screenId);
      return;
    }
    await startBatch(chatId, chat, direct.quality, undefined, fromId);
    return;
  }
  const defaultQuality = env.defaultQuality === "720P" ? "720P" : "480P";
  await startBatch(chatId, chat, defaultQuality, undefined, fromId);
}

async function selectAnime(
  chatId: number,
  chat: NvChatSession,
  chosen: { title: string; url: string },
  preferLang?: "VF" | "VOSTFR",
  /** 9.50 : demande directe — après le câblage, on résout saison/épisode/qualité sans écrans. */
  direct?: DirectRequest,
  /** 9.53 : demandeur (from.id) — attribution des fichiers livrés (purge personnelle). */
  fromId?: number,
): Promise<void> {
  const novabox = newNovaboxSession(chosen.title, chosen.url);
  novabox.userSearchQuery = chat.novabox?.userSearchQuery; // conservé pour « ⬅️ Résultats »
  // 9.45 : parcours va (voiranime) — la source se détecte par l'URL (valable
  // depuis la recherche, l'historique, les favoris ou la bibliothèque) et les
  // résultats complets sont conservés : wireSessionSeasons câble les entrées
  // DLE (langue + slug) sans aucune requête.
  const isVaEntry = isVoiranimeEntryUrl(chosen.url);
  if (isVaEntry) novabox.source = "va";
  novabox.searchResults = chat.novabox?.searchResults;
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
    // 9.45 : fiche va ouverte HORS recherche (historique, favoris,
    // bibliothèque) — on reconstruit les entrées DLE de la fiche : une par
    // langue RÉELLE (API episodes), jamais devinée.
    if (isVaEntry && !(novabox.searchResults ?? []).some((e) => e.url === chosen.url)) {
      try {
        const langs = await voiranimeSeasonLanguages(chosen.url);
        if (langs) {
          const entries: Array<{ title: string; subtitle: string; url: string; language: "VF" | "VOSTFR" }> = [];
          if (langs.hasVf) {
            entries.push({ title: `${chosen.title} VF`, subtitle: "VF", url: chosen.url, language: "VF" });
          }
          if (langs.hasVostfr) {
            entries.push({ title: `${chosen.title} VOSTFR`, subtitle: "VOSTFR", url: chosen.url, language: "VOSTFR" });
          }
          if (entries.length > 0) novabox.searchResults = entries;
        }
      } catch {}
    }
    // 9.25 : l'affiche est chargée en PARALLÈLE de l'analyse des saisons
    // (elle ne ralentit jamais le parcours).
    const [result, poster] = await Promise.all([
      wireSessionSeasons(novabox, chosen, preferLang ?? rtConfig.defaultLang),
      fetchAnimePoster(chosen.url),
    ]);
    chat.posterUrl = poster;
    recordView({ chatId, title: chosen.title, url: chosen.url, posterUrl: poster ?? null }); // 9.32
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
    // 9.50 : demande directe → résolution automatique (la fiche reste visible).
    if (direct) {
      await continueDirectDownload(chatId, chat, direct, fromId);
      return;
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
  if (chat.randomPulse) {
    rows.push([{ text: "🎲 Autre pioche", callback_data: encodeCb({ scope: "random" }) }]);
  }
  // 9.26 (phase 4) : suivi — suit la DERNIÈRE saison de la liste (celle qui
  // s'étoffe). L'état du bouton reflète le suivi réel (jamais de doublon).
  const trackSeason = seasons[seasons.length - 1];
  if (trackSeason) {
    const wKey = watchKey(novabox.animeUrl, (novabox.selectedLanguage || "VOSTFR").toUpperCase(), trackSeason.name);
    const followed = findWatch(listWatch(), wKey);
    rows.push([
      followed
        ? { text: `🔕 Suivi · ${truncate(trackSeason.name, 16)}`, callback_data: encodeCb({ scope: "unwatch" }) }
        : { text: `🔔 Suivre · ${truncate(trackSeason.name, 16)}`, callback_data: encodeCb({ scope: "watch" }) },
    ]);
  }
  // 9.32 (phase 3) : favoris — indépendants du suivi (⭐ = raccourci fiche).
  const isFav = findFavorite(chatId, novabox.animeUrl) != null;
  rows.push([
    isFav
      ? { text: "★ En favori — retirer", callback_data: encodeCb({ scope: "unfav" }) }
      : { text: "⭐ Ajouter aux favoris", callback_data: encodeCb({ scope: "fav" }) },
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
    let lists: Record<number, string[]>;
    if (season.isVoiranime) {
      // 9.45 : catalogue DLE (voiranime) — épisodes via l'API episodes (vf/
      // vostfr), joueurs résolus AU LANCEMENT du lot (fillVoiranimePlayers),
      // exactement le mécanisme WhatsApp.
      const vaEps = voiranimeSelectableEpisodes(
        await voiranimeEpisodes(season.url, season.language ?? novabox.selectedLanguage ?? "VF"),
      );
      novabox.voiranimeAnimeUrl = season.url;
      novabox.voiranimeEpisodes = vaEps;
      lists = { 1: new Array(vaEps.length).fill("") };
      // 9.46 (terrain : écran « chargement » collé SANS aucune trace) : la
      // branche DLE logge comme les autres — succès ET échec (cause exacte).
      console.log(`[nv] épisodes DLE : ${vaEps.length} (langue ${season.language ?? novabox.selectedLanguage ?? "?"})`);
      if (vaEps.length === 0) {
        const cause = lastVoiranimeEpisodesFailure();
        if (cause) console.warn(`[nv] épisodes DLE indisponibles : ${cause}`);
      }
    } else {
      novabox.voiranimeEpisodes = undefined; // hygiène : plus une saison DLE
      novabox.voiranimeAnimeUrl = undefined;
      // 9.20 : la page saison porte les listes (epsJeton + api/lien.php) —
      // parseEpisodes de novabox gère tout, même l'URL episodes.js morte.
      lists = await parseEpisodes(season.url + "episodes.js");
    }
    novabox.episodes = lists;
    const total = Math.max(0, ...Object.values(lists ?? {}).map((arr) => arr?.length ?? 0));
    if (total === 0) {
      // 9.46 : honnêteté — un échec de l'API (429, réseau) n'est PAS
      // « aucun épisode » : la cause exacte s'affiche, réessai possible.
      const vaCause = season.isVoiranime ? lastVoiranimeEpisodesFailure() : null;
      const text = vaCause
        ? `${NV_MARK} ⏳ <b>${esc(truncate(novabox.animeTitle, 40))}</b>\n📖 ${esc(season.name)} — épisodes momentanément indisponibles.\n<i>${esc(vaCause)}</i>\nRéessaie dans un instant.`
        : `${NV_MARK} ❌ <b>${esc(truncate(novabox.animeTitle, 40))}</b>\n📖 ${esc(season.name)} — aucun épisode disponible.`;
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
  // 9.26 (phase 4) : suivi de la saison COURANTE (précis : c'est elle qu'on
  // compte). État réel du bouton → aucun doublon possible.
  if (novabox.selectedSeason) {
    const wKey = watchKey(novabox.animeUrl, (novabox.selectedLanguage || "VOSTFR").toUpperCase(), novabox.selectedSeason.name);
    const followed = findWatch(listWatch(), wKey);
    rows.push([
      followed
        ? { text: `🔕 Suivi · ${truncate(novabox.selectedSeason.name, 16)}`, callback_data: encodeCb({ scope: "unwatch" }) }
        : { text: `🔔 Suivre · ${truncate(novabox.selectedSeason.name, 16)}`, callback_data: encodeCb({ scope: "watch" }) },
    ]);
  }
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

/**
 * 9.50 : sonde des qualités réelles AVEC cache de session (10 min) —
 * factorisée : le flux interactif ET la demande directe partagent le même
 * cache (une seule sonde réseau pour les deux).
 */
async function qualityScanFor(
  chat: NvChatSession,
  novabox: AnimeSession,
  firstEpisode: number,
  onProbe?: () => Promise<void>,
): Promise<{
  key: string;
  at: number;
  labels: string[];
  sizesMB: Record<string, number>;
  hosts: string[];
  masked720?: string;
}> {
  const cacheKey = `${novabox.selectedSeason?.name ?? ""}|${novabox.selectedLanguage ?? ""}|${firstEpisode}`;
  const fresh = chat.qualityScan && chat.qualityScan.key === cacheKey && Date.now() - chat.qualityScan.at < 10 * 60_000;
  if (fresh && chat.qualityScan) return chat.qualityScan;
  if (onProbe) await onProbe();
  const probed = await probeRealQualities(novabox, firstEpisode);
  const scan = { key: cacheKey, at: Date.now(), ...probed };
  chat.qualityScan = scan;
  return scan;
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
  const scan = await qualityScanFor(chat, novabox, sel[0], async () => {
    await api.editMessageText(chatId, messageId, `${header}🔎 Inspection des flux réels de la source…`);
  });

  if (scan.labels.length > 0) {
    // Boutons = les qualités que la source SERT VRAIMENT (terrain 13/12 :
    // « un seul flux 1080P servi » → un seul bouton, étiquette honnête).
    const buttons = scan.labels.map((label) => {
      const size = scan.sizesMB[label];
      const text = scan.labels.length === 1
        ? `${qualityDot(label)} ${label}${size ? ` · ${fmtMB(size)}` : ""} (seul flux servi)`
        : `${qualityDot(label)} ${label}${size ? ` · ${fmtMB(size)}` : ""}`;
      return { text, callback_data: encodeCb({ scope: "dl", quality: label }) };
    });
    // 9.63f (owner) : « 720P légère » — même 720P recompressée (x264 CRF,
    // audio copié, ~−30-40 % de Mo) en échange d'un encodage CPU plus long
    // (plusieurs minutes/épisode sur le plan actuel). Bouton SEULEMENT quand
    // la 720P est confirmée (porte voe 9.63c) — sinon rien à alléger.
    if (scan.labels.includes("720P")) {
      const s720 = scan.sizesMB["720P"];
      const lightMB = s720 ? Math.max(1, Math.round(s720 * 0.65)) : 0;
      buttons.push({
        text: `🪶 720P légère${lightMB ? ` · ~${fmtMB(lightMB)}` : " · −30-40 %"}`,
        callback_data: encodeCb({ scope: "dl", quality: "720PL" }),
      });
    }
    const rows: TgButton[][] = [];
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    rows.push([{ text: "⬅️ Épisodes", callback_data: encodeCb({ scope: "back", to: "grid" }) }]);
    const qualityText =
      scan.labels.length === 1
        ? `Qualité réelle de la source : <b>${scan.labels[0]}</b> — la source ne sert qu'UN flux pour cet épisode.\n<i>L'étiquette du fichier livré sera exacte.</i>`
        : `Qualités réellement servies par la source (sondées) :\n${scan.labels
            .map((l) => `${qualityDot(l)} <b>${l}</b>${scan.sizesMB[l] ? ` — ~${fmtMB(scan.sizesMB[l])}` : ""}`)
            .join("\n")}`;
    // 9.63d : le masquage 720P est EXPLIQUÉ sur l'écran — sinon l'owner voit
    // une « disparition » là où c'est une garantie d'honnêteté (terrain
    // 31/08 : « je ne vois pas de 720p pk tu les a enlever »).
    const maskedNote = scan.masked720
      ? `\n⚠️ <b>720P masquée</b> — ${esc(scan.masked720)} ; une demande 720P serait servie en 480P puis 1080P.`
      : "";
    // 9.63f : la promesse du bouton léger est écrite noir sur blanc.
    const lightNote = scan.labels.includes("720P")
      ? "\n🪶 <i>720P légère = la même 720P recompressée (~−35 % de Mo) — encodage de plusieurs minutes par épisode.</i>"
      : "";
    await editScreen(chatId, chat, messageId, `${header}Quelle qualité ?\n${qualityText}${maskedNote}${lightNote}`, rows);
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

/**
 * 9.63f : étiquette AFFICHÉE — le jeton interne « 720PL » (bouton/recette
 * légère) se lit « 720P légère » partout où l'utilisateur le voit.
 */
const qualityDisplay = (q: string): string => (q.toUpperCase() === "720PL" ? "720P légère" : q);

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
): Promise<{ labels: string[]; sizesMB: Record<string, number>; hosts: string[]; masked720?: string }> {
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
    let labels: string[] = []; // 9.63c : la porte 720P peut masquer une étiquette invérifiable
    const sizesMB: Record<string, number> = {};
    for (const t of scan.tracks) {
      const label = (t.resolution || "").toUpperCase();
      if (!label || labels.includes(label)) continue;
      labels.push(label);
      if (t.fileSizeBytes) sizesMB[label] = Math.round(t.fileSizeBytes / (1024 * 1024));
    }
    labels.sort((a, b) => nvQualityRank(a) - nvQualityRank(b));
    let masked720: string | undefined; // 9.63d : la raison remonte à l'écran
    // 9.63c (retour owner) : le bouton 720P n'apparaît QUE si le lecteur VOE
    // confirme une piste 720P EXACTE (file_tag du payload). Terrain Konosuba
    // : ansembed/uqload affichaient « 720P » et la livraison retombait sur
    // du 1080P — un bouton qu'on ne peut pas livrer est un mensonge. Sans
    // confirmation voe : 720P masquée, une demande 720P retombera
    // automatiquement sur 480P puis 1080P (chaîne de livraison 9.63c).
    if (labels.includes("720P")) {
      const voeMirrors = mirrorUrls.filter((u) => isVoeStyleUrl(u));
      let voeOk: string | null = null;
      // 9.63d : la raison du masquage est NOMMÉE (terrain 31/08 : « pk tu
      // les a enlever » — voe muet ? sondé sans 720P ? l'owner doit savoir).
      let voeWhy = "pas de piste 720P exacte sur voe";
      if (voeMirrors.length > 0) {
        try {
          const t = await resolveCanonicalQualityTrack(voeMirrors, "720P", undefined, {
            refererHint: novobox.selectedSeason?.url || undefined,
            // 9.63d : une étiquette synthétique ne « vérifie » JAMAIS la
            // 720P — seul un file_tag ou une variante réelle du master compte.
            requireRealLabel: true,
          });
          if (t?.exact) voeOk = t.mirror;
          else if (t) voeWhy = `voe sondé mais sans piste 720P exacte (info : ${t.label})`;
          else voeWhy = "voe muet (extraction voe échouée — détails dans [STREAM_EXTRACTOR] voe)";
        } catch {}
      }
      if (voeOk) {
        log(`sonde qualités : 720P vérifiée sur voe (${voeOk}) — livrable.`);
      } else {
        labels = labels.filter((l) => l !== "720P");
        delete sizesMB["720P"];
        log(
          `sonde qualités : 720P masquée — ${voeWhy} (${voeMirrors.length} miroir(s) voe sur ${mirrorUrls.length}); une demande 720P passera sur 480P puis 1080P.`,
        );
        masked720 = voeWhy;
      }
    }
    if (labels.length > 0) {
      log(`sonde qualités réelles : ${labels.join(" / ")} (hôtes : ${scan.hosts.join(" + ") || "?"})`);
    }
    return { labels, sizesMB, hosts: scan.hosts, masked720: masked720 ?? undefined };
  } catch (e: any) {
    console.warn(`[nv] sonde qualités réelles échouée : ${e?.message || e}`);
    return { labels: [], sizesMB: {}, hosts: [] };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Batch : le cœur novabox (delivery.ts) + livraison TÉLÉGRAM immédiate
// ─────────────────────────────────────────────────────────────────────────────

async function startBatch(chatId: number, chat: NvChatSession, quality: string, screenMessageId?: number, fromId?: number): Promise<void> {
  const novabox = chat.novabox;
  const sel = Array.from(chat.selected).sort((a, b) => a - b);
  if (sel.length === 0 || !novabox || !novabox.episodes || !novabox.selectedSeason) return;
  // 9.37 (P1) : la boucle d'updates n'est plus bloquée par un lot — sans
  // cette garde, un double-clic relancerait un second lot en parallèle.
  if (chat.batchInFlight) {
    await api.sendMessage(
      chatId,
      `${NV_MARK} ⏳ <b>Un lot est déjà en cours</b>\nAttends sa fin (carte de lot ci-dessus) — les épisodes déjà livrés restent actifs.`,
    );
    return;
  }
  const lang = novabox.selectedLanguage || "VOSTFR";
  const seasonTag = `S${(novabox.selectedSeason.name.match(/\d+/)?.[0] ?? "1").padStart(2, "0")}`;

  const header =
    `${NV_MARK} <b>${esc(truncate(novabox.animeTitle, 40))}</b>\n` +
    `📖 ${esc(novabox.selectedSeason.name)} · ${langFlag(lang)} · ${qualityDot(quality)} ${qualityDisplay(quality)} · ${sel.length} ép.`;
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

  // 9.37 (P1 — réactivité) : le lot tourne en TÂCHE DE FOND. Avant, l'attente
  // de runNvBatch BLOQUAIT la boucle getUpdates : pendant un téléchargement
  // (souvent plusieurs minutes), le bot ne répondait plus à RIEN. La tâche de
  // fond garde les mêmes mécanismes (job, garde mémoire/disque, livraison au
  // fil de l'eau) ; les envois Telegram restent sérialisés par la file tg.ts.
  chat.batchInFlight = true;
  chat.deliveryFailures = 0; // 9.51 (audit B9) : compteur du lot courant
  // 9.45 : catalogue DLE — les joueurs des épisodes CHOISIS sont résolus
  // MAINTENANT (une requête API → miroirs par hébergeur, listes 1..3) : le
  // moteur de téléchargement reçoit exactement les mêmes listes de miroirs
  // que WhatsApp, redondance anti-perte comprise.
  if (novabox.voiranimeEpisodes?.length && novabox.voiranimeAnimeUrl) {
    await fillVoiranimePlayers(novabox, sel.map((n) => n - 1));
  }
  const params = {
    animeTitle: novabox.animeTitle,
    seasonName: novabox.selectedSeason.name,
    seasonTag,
    lang,
    resolution: quality,
    episodeNumbers: sel,
    episodes: novabox.episodes,
    labels: novabox.episodeListLabels,
    // 9.63c : la livraison sonde les lecteurs avec le MÊME référent que la
    // sonde qualité (page saison) — conditions identiques, pistes identiques.
    refererHint: novabox.selectedSeason?.url ?? undefined,
  };
  void runBatchTask(chatId, chat, { ...params, ownerTgId: fromId }, messageId, header, sel, quality);
}

/**
 * 9.37 (P1) : le corps du lot, détaché — erreurs capturées (jamais de crash
 * du bot), état libéré dans un finally, récap honnête inchangé.
 */
async function runBatchTask(
  chatId: number,
  chat: NvChatSession,
  params: {
    animeTitle: string;
    seasonName: string;
    seasonTag: string;
    lang: string;
    resolution: string;
    episodeNumbers: number[];
    episodes: Record<number, string[]>;
    labels?: Record<number, { host: string; language: string }>;
    ownerTgId?: number;
  },
  messageId: number,
  header: string,
  sel: number[],
  quality: string,
): Promise<void> {
  let delivered = 0;
  // 9.37 (P4) : la carte de lot est éditée AU PLUS toutes les 2,5 s — la
  // progression reste lisible SANS inonder Telegram (débit préservé pour
  // les réponses interactives et les liens).
  let lastCardEditAt = 0;
  try {
  const result = await runNvBatch(
    params,
    {
      onProgress: (epNum, pct) => {
        const now = Date.now();
        if (now - lastCardEditAt < 2500) return;
        lastCardEditAt = now;
        void api.editMessageText(
          chatId,
          messageId,
          `${header}\n${bar(pct)} ${Math.round(pct)} % · ${epTag(epNum)} en cours\n✅ ${delivered} livré(s)`,
        );
      },
      onEpisode: (outcome) => {
        if (outcome.kind === "link") delivered += 1;
        void deliverOutcome(chatId, header, messageId, outcome).then((sent) => {
          // 9.51 (audit B9) : un épisode peut être « enregistré » (lien vivant)
          // sans que son MESSAGE soit parti — compté, affiché honnêtement.
          if (!sent) chat.deliveryFailures = (chat.deliveryFailures ?? 0) + 1;
        });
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
  // 9.51 (audit B8) : la valeur affichée suit la configuration RÉELLE
  // (NEBULA_LINK_TTL_MIN, bornée [5, 120] par le coffre) — plus de « 30 min »
  // figé qui mentait si l'owner avait réglé autre chose.
  if ((chat.deliveryFailures ?? 0) > 0) {
    lines.push(`⚠️ ${chat.deliveryFailures} message(s) non envoyé(s) (Telegram) — les épisodes sont PRÊTS : reprends leurs liens depuis l'historique (🔗).`);
  }
  lines.push(`🔗 Liens valables ${getLinkTtlMinutes()} min — chaque téléchargement relance le délai.`);
  // 9.32 (phase 7) : relance RÉELLE des échoués (même moteur, mêmes
  // protections). L'annulation/pause n'est pas supportée par le moteur
  // novabox — aucun bouton simulé.
  const recapRows: TgButton[][] = [];
  if (result.failed.length > 0) {
    chat.retryFailed = { quality, episodes: [...result.failed] };
    recapRows.push([
      { text: `↻ Relancer ${result.failed.length} échoué(s)`, callback_data: encodeCb({ scope: "dlretry" }) },
    ]);
  }
  await editScreen(chatId, chat, messageId, lines.join("\n"), recapRows);

  // 9.50 (Feature B) : l'historique porte désormais les RÉFÉRENCES réelles
  // des épisodes livrés (tokens du coffre — pas de fichier copié, pas d'URL
  // complète : elle se reconstruit depuis la config publique + le token).
  const histEps = result.links.map((l) => ({
    ep: l.epNum,
    token: tokenOf(l.downloadUrl),
    filename: l.filename,
    sizeMB: l.sizeMB,
    expiresAt: l.expiresAt,
  }));

  // 9.50 (Feature C) : page de lot — UNIQUEMENT pour un lot multi-épisodes
  // avec au moins un succès (un épisode isolé a déjà sa fiche de lien
  // individuelle ; un lot sans succès n'a rien à montrer). Manifeste
  // persisté : la page survit au redémarrage du bot tant que les liens
  // vivent ; chaque rendu REVALIDE les tokens (jamais de faux lien).
  let batchId: string | undefined;
  if (env.publicUrl && shouldSendBatchPage(sel.length, result.links.length)) {
    try {
      const manifest = buildBatchManifest({
        jobId: result.jobId,
        chatId,
        title: params.animeTitle,
        seasonName: params.seasonName,
        seasonTag: params.seasonTag,
        lang: params.lang,
        quality,
        links: result.links,
        failed: result.failed,
      });
      pruneBatchManifests(); // borné : 30 lots, purgés 24 h après leur mort
      // (le manifeste référence les tokens : pas d'URL privée loguée ici)
      saveBatchManifest(manifest);
      batchId = manifest.id;
      await api.sendMessage(
        chatId,
        `${NV_MARK} 📦 <b>Tous les épisodes sont prêts !</b>\nUne page rassemble les ${result.links.length} lien(s) du lot :`,
        inlineKeyboard([[{ text: "🌐 Ouvrir tous les téléchargements", url: batchPageUrl(env.publicUrl, manifest.id) }]]),
      );
    } catch (e: any) {
      log(`page de lot impossible : ${String(e?.message || e)}`); // le lot reste livré
    }
  }

  recordDownload({
    title: params.animeTitle,
    season: params.seasonName,
    lang: params.lang,
    quality,
    episodes: result.links.length,
    at: Date.now(),
    chatId,
    eps: histEps,
    failedEps: result.failed,
    batchId,
  }); // 9.32/9.50 : historique des lots terminés + références d'épisodes
  // 9.53 : statistiques de fait du demandeur (User Manager) — rien si le lot
  // a été lancé avant 9.53 sans attribution.
  if (params.ownerTgId) {
    bumpUserStats(params.ownerTgId, { downloads: 1, episodes: result.links.length });
  }

  chat.selected.clear();
  chat.awaitRange = false;
  } catch (e: any) {
    // 9.37 (P5) : une erreur dans le lot ne tue NI le bot NI la carte —
    // message honnête sur place, état libéré (finally).
    log(`lot « ${params.animeTitle} » interrompu : ${String(e?.message || e)}`);
    await api.editMessageText(
      chatId,
      messageId,
      `${header}\n⚠️ Lot interrompu (${esc(truncate(String(e?.message || e), 80))}) — les épisodes déjà livrés restent valables.`,
    );
  } finally {
    chat.batchInFlight = false;
  }
}

/**
 * Livraison d'UN épisode : envoyée IMMÉDIATEMENT (le lien arrive dès qu'il est
 * prêt). 9.28 (terrain 13/12 : flood Telegram « retry after 11 ») : un
 * échec d'envoi n'abandonne PLUS le lien — 2 tentatives espacées de 12 s
 * (la file d'envoi tg.ts espace déjà les messages et respecte le Retry-After).
 */
async function deliverOutcome(
  chatId: number,
  header: string,
  messageId: number,
  outcome: NvEpisodeOutcome,
): Promise<boolean> {
  // 9.51 (audit B9) : rend VRAI si l'épisode est parti, FAUX sinon — le récap
  // peut enfin distinguer « lien enregistré » de « message réellement reçu ».
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await deliverOutcomeOnce(chatId, header, messageId, outcome);
      return true;
    } catch (e: any) {
      const tag = outcome.kind === "link" || outcome.kind === "fail" ? epTag(outcome.epNum) : "?";
      log(`livraison ${tag} : tentative ${attempt}/2 échouée — ${String(e?.message || e)}`);
      if (attempt < 2) await new Promise((r) => setTimeout(r, 12_000));
    }
  }
  return false;
}

async function deliverOutcomeOnce(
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

/**
 * 9.32 (phase 7) — Download Manager 2.0 : présentation organisée du MOTEUR
 * novabox (mêmes jobs réels, zéro simulation) : en cours (barre + épisode
 * courant + file d'attente), terminés, échecs — plus liens/coffre. Pause,
 * reprise et annulation ne sont pas supportées par le moteur : elles
 * n'apparaissent pas (le récap de lot porte la RELANCE réelle des échecs).
 */
async function showStatus(chatId: number, chat: NvChatSession, messageId?: number): Promise<void> {
  const stats = nvDeliveryStats();
  const jobs = nvRecentJobs();
  const lines: string[] = [`${NV_MARK} 📥 <b>Téléchargements</b>`, ""];

  const running = jobs.find((j) => j.status === "downloading" || j.status === "packaging");
  if (running) {
    const done = running.episodes.filter((e) => e.status === "completed").length;
    const pct = Math.round((done / Math.max(1, running.totalEpisodes)) * 100);
    const current = running.episodes.find((e) => e.status === "downloading");
    const queued = running.episodes.filter((e) => e.status === "pending").length;
    lines.push(`<b>▶️ En cours</b> — ${esc(cut(running.animeTitle, 30))} · ${esc(running.season)}`);
    lines.push(`${bar(pct)} ${pct} % · ${done}/${running.totalEpisodes} livré(s)`);
    if (current) lines.push(kv("⏬", `E${current.epNum} en cours · ${current.progressPercent} %`));
    if (queued > 0) lines.push(kv("⏳", `${queued} épisode(s) en attente`));
  } else {
    lines.push("▶️ Aucun lot en cours");
  }

  const completed = jobs.filter((j) => j.status === "completed").slice(0, 3);
  if (completed.length > 0) {
    lines.push("", "<b>✅ Terminés</b>");
    for (const job of completed) {
      const size = job.episodes.reduce((acc: number, e: { sizeMB?: number }) => acc + (e.sizeMB ?? 0), 0);
      lines.push(
        `• ${esc(cut(job.animeTitle, 26))} · ${esc(job.season)} · ${job.episodes.filter((e) => e.status === "completed").length}/${job.totalEpisodes} ép.${size > 0 ? ` · ${fmtMB(size)}` : ""}`,
      );
    }
  }
  const failed = jobs.filter((j) => j.status === "failed").slice(0, 3);
  if (failed.length > 0) {
    lines.push("", "<b>❌ Échecs</b>");
    for (const job of failed) {
      const failedEps = job.episodes.filter((e) => e.status === "failed").length;
      lines.push(`• ${esc(cut(job.animeTitle, 26))} · ${esc(job.season)} · ${failedEps} échec(s) — ${esc(job.error ?? "source indisponible")}`);
    }
    if (chat.retryFailed && chat.retryFailed.episodes.length > 0) {
      lines.push(`<i>↻ relance possible depuis le récap du lot concerné.</i>`);
    }
  }

  lines.push("");
  lines.push(kv("🔗", `Liens actifs : <b>${stats.links}</b> · 30 min glissantes`));
  lines.push(kv("💾", `Coffre : <b>${fmtMB(stats.totalMB)}</b>`));

  const rows: TgButton[][] = [
    [{ text: "🔄 Actualiser", callback_data: encodeCb({ scope: "status" }) }],
    [
      { text: "📚 Bibliothèque", callback_data: encodeCb({ scope: "library" }) },
      { text: "🧹 Purger", callback_data: encodeCb({ scope: "purge" }) },
    ],
    [{ text: "◆ Menu", callback_data: encodeCb({ scope: "menu" }) }],
  ];
  if (messageId) await editScreen(chatId, chat, messageId, lines.join("\n"), rows);
  else await sendScreen(chatId, chat, lines.join("\n"), rows);
}

/**
 * 9.53 : /purge = purge PERSONNELLE. L'écran n'annonce QUE les fichiers du
 * demandeur (les autres utilisateurs ne sont jamais comptés ni touchés) ;
 * l'owner voit en plus le total du coffre et l'option globale (vérifiée
 * côté serveur au clic — jamais seulement masquée).
 */
async function showPurgeConfirm(chatId: number, chat: NvChatSession, fromId: number, messageId?: number): Promise<void> {
  const records = listTempRecords();
  const mine = records.filter((r) => r.ownerTgId === fromId);
  const mineMB = mine.reduce((acc, r) => acc + (r.sizeMB || 0), 0);
  const activeMine = mine.filter((r) => r.jobId && jobIsActive(r.jobId)).length;
  const stats = nvDeliveryStats();
  const owner = isOwner(fromId);
  const text =
    `${NV_MARK} 🧹 <b>Purge — tes fichiers</b>\n\n` +
    `• <b>${mine.length}</b> fichier(s) à toi au coffre · ${fmtMB(Math.round(mineMB * 10) / 10)}\n` +
    (activeMine > 0 ? `• ⏳ ${activeMine} en cours de lot — épargnés\n` : "") +
    `• Les fichiers des autres utilisateurs ne sont <b>jamais</b> touchés.\n` +
    (owner
      ? `\n👑 Coffre complet : ${stats.links} lien(s) · ${fmtMB(stats.totalMB)} — <b>/purgeall</b> pour tout purger.`
      : "") +
    `\n\n<i>Immédiat et irréversible. Les liens expirés ne sont jamais réactivés.</i>`;
  const rows: TgButton[][] = [
    [
      { text: "🔴 Purger mes fichiers", callback_data: encodeCb({ scope: "purge!" }) },
      { text: "Annuler", callback_data: encodeCb({ scope: "cancel" }) },
    ],
  ];
  if (owner) {
    rows.push([
      { text: "🗑️ Purger TOUT le coffre", callback_data: encodeCb({ scope: "purgeall" }) },
    ]);
  }
  if (messageId) await editScreen(chatId, chat, messageId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
}

/** Job de lot vivant ? (une purge épargne toujours les téléchargements en vol). */
function jobIsActive(jobId: string | undefined): boolean {
  if (!jobId) return false;
  return nvRecentJobs().some((j) => j.id === jobId && (j.status === "downloading" || j.status === "packaging"));
}

/** Purge personnelle — fichiers attribués au demandeur UNIQUEMENT. */
async function runPurge(chatId: number, chat: NvChatSession, messageId: number, fromId: number): Promise<void> {
  const result = nvPurgeOwnedBy(fromId);
  const lines: string[] = [`${NV_MARK} 🧹 <b>Purge personnelle effectuée</b>`];
  lines.push(`🗑️ ${result.deletedCount} fichier(s) supprimé(s) · ${fmtMB(result.freedMB)} libérés`);
  if (result.activeSkipped > 0) lines.push(`⏳ ${result.activeSkipped} fichier(s) épargné(s) — lot en cours`);
  if (result.failedCount > 0) lines.push(`⚠️ ${result.failedCount} suppression(s) échouée(s)`);
  if (result.othersCount > 0 || result.unknownCount > 0) {
    lines.push(`🔒 Fichiers non concernés : ${result.othersCount} d'autres utilisateur(s) · ${result.unknownCount} sans propriétaire identifiable`);
  }
  await api.editMessageText(chatId, messageId, lines.join("\n"));
  chat.screen = undefined;
}

/** Confirmation de la purge GLOBALE (owner uniquement — re-vérifiée au GO). */
async function showPurgeAllConfirm(chatId: number, chat: NvChatSession, messageId?: number): Promise<void> {
  const stats = nvDeliveryStats();
  const records = listTempRecords();
  const active = records.filter((r) => jobIsActive(r.jobId)).length;
  const text =
    `${NV_MARK} 🗑️ <b>Purge GLOBALE du coffre</b>\n\n` +
    `• ${stats.links} lien(s) · ${fmtMB(stats.totalMB)} — TOUS les utilisateurs\n` +
    (active > 0 ? `• ⏳ ${active} fichier(s) de lot(s) en cours seront épargnés\n` : "") +
    `• Suivie du nettoyage global (expirés, orphelins, débris tmp).\n\n` +
    `<i>Immédiat et irréversible — action de propriétaire.</i>`;
  const rows: TgButton[][] = [
    [
      { text: "🔴 Purger tout le coffre", callback_data: encodeCb({ scope: "purgeall!" }) },
      { text: "Annuler", callback_data: encodeCb({ scope: "cancel" }) },
    ],
  ];
  if (messageId) await editScreen(chatId, chat, messageId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
}

/** Purge globale — OWNER uniquement (double vérification serveur ici). */
async function runPurgeAll(chatId: number, messageId: number, fromId: number): Promise<void> {
  if (!isOwner(fromId)) {
    await api.editMessageText(chatId, messageId, "⛔ Purge globale réservée au propriétaire.");
    return;
  }
  const result = nvPurgeAll();
  const lines: string[] = [`${NV_MARK} 🗑️ <b>Purge globale effectuée</b>`];
  lines.push(`🗑️ ${result.deletedCount} élément(s) supprimé(s) · ${fmtMB(result.freedMB)} libérés`);
  if (result.sweptCount > 0) lines.push(`🧹 dont ${result.sweptCount} expiré(s)/orphelin(s)`);
  if (result.activeSkipped > 0) lines.push(`⏳ ${result.activeSkipped} fichier(s) épargné(s) — lot(s) en cours`);
  if (result.failedCount > 0) lines.push(`⚠️ ${result.failedCount} suppression(s) échouée(s)`);
  await api.editMessageText(chatId, messageId, lines.join("\n"));
  log(`purge globale par owner ${fromId} : ${result.deletedCount} élément(s), ${result.freedMB} Mo`);
}

// ─────────────────────────────────────────────────────────────────────────────
// 9.53 : ADMINISTRATION — statistiques, utilisateurs, bannissements,
// sous-administrateurs (Telegram). Consultation : owner + sous-admins.
// Modération (ban/unban/subadmin) et purge globale : OWNER uniquement,
// vérifié CÔTÉ SERVEUR à chaque action. Les mêmes actions sont exposées au
// User Manager du dashboard (botserver, session owner uniquement).
// ─────────────────────────────────────────────────────────────────────────────

const USERS_PER_PAGE = 8;

const ROLE_LABEL: Record<string, string> = { owner: "👑 owner", subadmin: "🛡️ sous-admin", guest: "👤 guest" };

function banLabel(ban: false | { kind: string; until?: number; reason?: string }): string {
  if (!ban) return "actif";
  if (ban.kind === "perm") return "⛔ banni (permanent)";
  const left = Math.max(0, Math.ceil(((ban.until ?? 0) - Date.now()) / 60000));
  return `⛔ banni (${left} min restant${left > 1 ? "s" : ""})`;
}

/** Fichiers du coffre attribués à un utilisateur (vue honnête). */
function tempFilesOf(tgId: number): { count: number; mb: number; active: number } {
  const recs = listTempRecords().filter((r) => r.ownerTgId === tgId);
  return {
    count: recs.length,
    mb: Math.round(recs.reduce((acc, r) => acc + (r.sizeMB || 0), 0) * 10) / 10,
    active: recs.filter((r) => jobIsActive(r.jobId)).length,
  };
}

async function showAdminStats(chatId: number, chat: NvChatSession, messageId?: number): Promise<void> {
  const views = userViews(env.ownerId, subAdminIds);
  const stats = nvDeliveryStats();
  const jobs = nvRecentJobs();
  const running = jobs.find((j) => j.status === "downloading" || j.status === "packaging");
  const banned = views.filter((u) => u.banned).length;
  const lines: string[] = [`${NV_MARK} 📊 <b>Statistiques du bot</b>`, ""];
  lines.push(kv("👥", `${views.length} utilisateur(s) connu(s)`));
  lines.push(kv("👑", `${views.filter((u) => u.role === "owner").length} owner · ${views.filter((u) => u.role === "subadmin").length} sous-admin · ${views.filter((u) => u.role === "guest").length} guest`));
  lines.push(kv("⛔", `${banned} banni(s)`));
  lines.push(kv("⬇️", `${views.reduce((a, u) => a + u.downloads, 0)} lot(s) · ${views.reduce((a, u) => a + u.episodes, 0)} épisode(s) livré(s)`));
  lines.push(kv("🔎", `${views.reduce((a, u) => a + u.searches, 0)} recherche(s)`));
  lines.push(kv("🔗", `${stats.links} lien(s) actif(s) · ${fmtMB(stats.totalMB)} au coffre`));
  if (running) lines.push(kv("▶️", `Lot en cours : ${esc(cut(running.animeTitle, 26))} · ${running.episodes.filter((e) => e.status === "completed").length}/${running.totalEpisodes}`));
  else lines.push(kv("▶️", "Aucun lot en cours"));
  const rows: TgButton[][] = [
    [
      { text: "👥 Utilisateurs", callback_data: encodeCb({ scope: "userlist" }) },
      { text: "🔄 Actualiser", callback_data: encodeCb({ scope: "userstats" }) },
    ],
    [{ text: "◆ Menu", callback_data: encodeCb({ scope: "menu" }) }],
  ];
  const text = lines.join("\n");
  if (messageId) await editScreen(chatId, chat, messageId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
}

async function showUserList(chatId: number, chat: NvChatSession, page: number, messageId?: number): Promise<void> {
  const views = userViews(env.ownerId, subAdminIds).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  const pages = Math.max(1, Math.ceil(views.length / USERS_PER_PAGE));
  const safe = Math.max(0, Math.min(page, pages - 1));
  const slice = views.slice(safe * USERS_PER_PAGE, safe * USERS_PER_PAGE + USERS_PER_PAGE);
  const lines: string[] = [`${NV_MARK} 👥 <b>Utilisateurs</b> — ${views.length} connu(s)`, ""];
  if (slice.length === 0) lines.push("Aucun utilisateur enregistré pour l'instant.");
  for (const u of slice) {
    const name = u.username ? `@${u.username}` : esc(cut(u.firstName || String(u.tgId), 18));
    lines.push(`${ROLE_LABEL[u.role]} · <b>${name}</b> · <code>${u.tgId}</code>\n   ${banLabel(u.banned)} · ${u.downloads} lot(s) · vu ${watchStamp(u.lastSeenAt, env.watchTz)}`);
  }
  if (pages > 1) lines.push("", `<i>Page ${safe + 1}/${pages}</i>`);
  lines.push("", "<i>Fiche : /userinfo &lt;id&gt; · bannissement : /ban (owner)</i>");
  const rows: TgButton[][] = [];
  if (pages > 1) {
    const nav: TgButton[] = [];
    if (safe > 0) nav.push({ text: "⏪", callback_data: encodeCb({ scope: "userpage", page: safe - 1 }) });
    if (safe < pages - 1) nav.push({ text: "⏩", callback_data: encodeCb({ scope: "userpage", page: safe + 1 }) });
    if (nav.length > 0) rows.push(nav);
  }
  rows.push([{ text: "📊 Statistiques", callback_data: encodeCb({ scope: "userstats" }) }]);
  rows.push([{ text: "◆ Menu", callback_data: encodeCb({ scope: "menu" }) }]);
  const text = lines.join("\n");
  if (messageId) await editScreen(chatId, chat, messageId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
}

async function showUserCard(chatId: number, chat: NvChatSession, tgId: number, messageId?: number): Promise<void> {
  const view = userViews(env.ownerId, subAdminIds).find((u) => u.tgId === tgId);
  if (!view) {
    await api.sendMessage(chatId, `◆ Utilisateur ${tgId} inconnu (il n'a jamais utilisé le bot).`);
    return;
  }
  const temp = tempFilesOf(tgId);
  const lines: string[] = [`${NV_MARK} 👤 <b>Fiche utilisateur</b>`, ""];
  lines.push(kv("🆔", `<code>${view.tgId}</code>`));
  if (view.firstName || view.lastName) lines.push(kv("Nom", `${esc(cut([view.firstName, view.lastName].filter(Boolean).join(" "), 40))}`));
  if (view.username) lines.push(kv("Pseudo", `@${esc(view.username)}`));
  lines.push(kv("Rôle", ROLE_LABEL[view.role]));
  lines.push(kv("Statut", banLabel(view.banned)));
  if (view.banned) {
    lines.push(kv("Depuis", watchStamp(view.banned.since, env.watchTz)));
    if (view.banned.until) lines.push(kv("Jusqu'à", watchStamp(view.banned.until, env.watchTz)));
    if (view.banned.reason) lines.push(kv("Motif", esc(cut(view.banned.reason, 60))));
    if (view.banned.by) lines.push(kv("Par", `<code>${view.banned.by}</code>`));
  }
  lines.push(kv("🔎", `${view.searches} recherche(s)`));
  lines.push(kv("⬇️", `${view.downloads} lot(s) · ${view.episodes} épisode(s)`));
  lines.push(kv("⭐", `${countFavoritesOf(tgId)} favori(s)`));
  lines.push(kv("🔔", `${countWatchOf(tgId)} suivi(s)`));
  lines.push(kv("📥", `${temp.count} fichier(s) au coffre · ${fmtMB(temp.mb)}${temp.active > 0 ? ` · ${temp.active} en cours` : ""}`));
  lines.push(kv("Vu", `${watchStamp(view.lastSeenAt, env.watchTz)} (1ʳᵉ fois ${watchStamp(view.firstSeenAt, env.watchTz)})`));
  const rows: TgButton[][] = [[
    { text: "👥 Liste", callback_data: encodeCb({ scope: "userlist" }) },
    { text: "◆ Menu", callback_data: encodeCb({ scope: "menu" }) },
  ]];
  const text = lines.join("\n");
  if (messageId) await editScreen(chatId, chat, messageId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
}

/** /ban &lt;id&gt; [durée 30m|2h|7j|perm] [motif] — OWNER uniquement. */
async function handleBanCommand(chatId: number, trimmed: string, fromId: number): Promise<void> {
  const parts = trimmed.split(/\s+/);
  const target = parts[1] || "";
  if (!/^\d+$/.test(target)) {
    await api.sendMessage(
      chatId,
      "◆ Usage : <b>/ban &lt;id&gt; [durée] [motif]</b>\nDurée : <code>30m</code> · <code>2h</code> · <code>1j</code> · <code>7j</code> · <code>perm</code> (défaut si absent : permanent)\nExemple : <code>/ban 111222333 2h spam</code>",
    );
    return;
  }
  const durationArg = parts[2] || "perm";
  const parsed = parseBanDuration(durationArg, Date.now());
  if (!parsed) {
    await api.sendMessage(chatId, "◆ Durée incomprise — formats : <code>30m</code>, <code>1h30</code>, <code>2h</code>, <code>7j</code>, <code>perm</code>.");
    return;
  }
  const reason = parts.slice(3).join(" ").slice(0, 120) || undefined;
  const result = banUser(Number(target), { kind: parsed.kind, since: Date.now(), ...(parsed.until ? { until: parsed.until } : {}), ...(reason ? { reason } : {}), by: fromId }, [env.ownerId]);
  if (!result.ok) {
    await api.sendMessage(chatId, `⚠️ ${result.error}`);
    return;
  }
  const until = parsed.until ? ` — expire ${watchStamp(parsed.until, env.watchTz)}` : " — permanent";
  await api.sendMessage(chatId, `✅ Utilisateur <code>${target}</code> banni${until}${reason ? `\n📝 Motif : ${esc(reason)}` : ""}`);
  log(`ban ${target} (${parsed.kind}) par owner ${fromId}`);
}

/**
 * /subadmin &lt;id&gt; on|off — OWNER uniquement. Met à jour DURABLEMENT
 * NV_AUTHORIZED_USERS (nv/.env) et l'applique IMMÉDIATEMENT (refreshEnv) :
 * aucun redémarrage nécessaire.
 */
async function handleSubAdminCommand(chatId: number, trimmed: string): Promise<void> {
  const parts = trimmed.split(/\s+/);
  const target = parts[1] || "";
  const action = (parts[2] || "").toLowerCase();
  if (!/^\d+$/.test(target) || (action !== "on" && action !== "off")) {
    await api.sendMessage(chatId, "◆ Usage : <b>/subadmin &lt;id&gt; on|off</b>\nExemple : <code>/subadmin 111222333 on</code>");
    return;
  }
  const result = setSubAdmin(Number(target), action === "on");
  if (!result.ok) {
    await api.sendMessage(chatId, `⚠️ ${result.error}`);
    return;
  }
  await api.sendMessage(
    chatId,
    action === "on"
      ? `✅ <code>${target}</code> est sous-administrateur (${result.count} au total) — effectif immédiatement.`
      : `✅ <code>${target}</code> n'est plus sous-administrateur (${result.count} restant(s)).`,
  );
}

/**
 * Sous-administrateur on/off : écriture DURABLE dans nv/.env
 * (NV_AUTHORIZED_USERS) + rechargement à chaud. L'owner est refusé (il est
 * au-dessus des sous-admins, jamais « rétrogradé » ni listé).
 */
export function setSubAdmin(tgId: number, on: boolean): { ok: boolean; error?: string; count: number } {
  const id = String(Math.floor(Number(tgId)));
  if (!/^\d+$/.test(id) || id === "0") return { ok: false, error: "Id Telegram invalide.", count: 0 };
  if (id === String(env.ownerId || "").trim()) {
    return { ok: false, error: "Le propriétaire a déjà tous les droits (rôle distinct).", count: 0 };
  }
  let values: Record<string, string> = {};
  try {
    values = readNvEnvFile();
  } catch {
    values = {};
  }
  const current = parseAuthorizedIds(values.NV_AUTHORIZED_USERS || "", env.ownerId);
  const next = on ? (current.includes(id) ? current : [...current, id]) : current.filter((x) => x !== id);
  values.NV_AUTHORIZED_USERS = next.join(",");
  writeNvEnvFile(values);
  envMtimeMs = 0; // force le rechargement (mtime seul peut coïncider)
  refreshEnv();
  return { ok: true, count: subAdminIds.length };
}

// ─────────────────────────────────────────────────────────────────────────────
// 9.26 (phase 2) : ⚙️ Paramètres + 📚 Bibliothèque
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 9.53 : les réglages langue/notifications sont GLOBAUX (tous les
 * utilisateurs) — leurs boutons ne sont proposés qu'aux ADMIN et l'action
 * reste vérifiée côté serveur (handleCallback setlang/notify). Le clavier
 * reste un réglage PERSONNEL (par chat) : ouvert à tous.
 */
async function showSettings(chatId: number, chat: NvChatSession, messageId?: number, fromId?: number): Promise<void> {
  const lang = rtConfig.defaultLang === "VF" ? "🇫🇷 VF" : "🇯🇵 VOSTFR";
  const notify = rtConfig.notify ? "🔔 Activées" : "🔕 Désactivées";
  const admin = fromId != null && isAdmin(fromId);
  const text =
    `${NV_MARK} ⚙️ <b>Paramètres</b>\n\n` +
    `🌐 Langue par défaut : <b>${lang}</b>\n` +
    `🔔 Notifications de suivi : <b>${notify}</b>\n` +
    `⌨️ Clavier de navigation : <i>masquable ci-dessous</i>\n` +
    (admin ? "" : "\n<i>🌐/🔔 : réglages globaux — administrateurs uniquement.</i>\n") +
    `\n<i>Le clavier se ré-affiche avec /start.</i>`;
  const rows: TgButton[][] = [];
  if (admin) {
    rows.push([
      { text: "🇫🇷 VF", callback_data: encodeCb({ scope: "setlang", lang: "VF" }) },
      { text: "🇯🇵 VOSTFR", callback_data: encodeCb({ scope: "setlang", lang: "VOSTFR" }) },
    ]);
    rows.push([
      { text: rtConfig.notify ? "🔕 Désactiver les notifications" : "🔔 Activer les notifications", callback_data: encodeCb({ scope: "notify" }) },
    ]);
  }
  rows.push([{ text: "⌨️ Masquer le clavier", callback_data: encodeCb({ scope: "hidekb" }) }]);
  rows.push([{ text: "◆ Menu", callback_data: encodeCb({ scope: "menu" }) }]);
  if (messageId) await editScreen(chatId, chat, messageId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
}

/**
 * 9.32 (phases 3-6) : 📚 Bibliothèque = HUB de l'espace personnel —
 * favoris, suivis, historique, téléchargements, profil. Chaque entrée est
 * une action réelle, chaque compteur un fait.
 */
async function showLibrary(chatId: number, chat: NvChatSession, messageId?: number): Promise<void> {
  const favCount = listFavorites(chatId).length;
  const watchCount = listWatch().filter((e) => e.chatId === chatId).length;
  // 9.53 : comptage SCOPÉ au chat (recherches/consultés) comme les lots.
  const history = {
    searches: searchesOf(chatId),
    views: viewsOf(chatId),
    downloads: listDownloadHistory(chatId),
  };
  const stats = nvDeliveryStats();
  const text =
    `${NV_MARK} 📚 <b>Bibliothèque</b>\n` +
    `⭐ ${favCount} favori(s) · 🔔 ${watchCount} suivi(s)\n` +
    `🕘 historique : ${history.searches.length} recherche(s), ${history.views.length} consulté(s), ${history.downloads.length} lot(s)\n` +
    `🔗 ${stats.links} lien(s) actif(s) · ${fmtMB(stats.totalMB)}`;
  const rows: TgButton[][] = [
    [
      { text: `⭐ Favoris (${favCount})`, callback_data: encodeCb({ scope: "favmenu" }) },
      { text: `🔔 Suivis (${watchCount})`, callback_data: encodeCb({ scope: "watchmenu" }) },
    ],
    [
      { text: "🕘 Historique", callback_data: encodeCb({ scope: "hist", tab: "view" }) },
      { text: "👤 Mon profil", callback_data: encodeCb({ scope: "profile" }) },
    ],
    [
      { text: "📥 Téléchargements", callback_data: encodeCb({ scope: "status" }) },
      { text: "🧹 Purger", callback_data: encodeCb({ scope: "purge" }) },
    ],
    [{ text: "◆ Menu", callback_data: encodeCb({ scope: "menu" }) }],
  ];
  if (messageId) await editScreen(chatId, chat, messageId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
}

// ─────────────────────────────────────────────────────────────────────────────
// 9.32 (phase 3) : ⭐ Favoris — liste, filtres RÉELS, recherche, pagination
// ─────────────────────────────────────────────────────────────────────────────

/** Snapshot filtré courant (recherche locale + filtres) — indices stables. */
function currentFavorites(chatId: number, chat: NvChatSession): FavoriteEntry[] {
  let entries = listFavorites(chatId);
  const q = (chat.favSearchQuery || "").trim().toLowerCase();
  if (q) entries = entries.filter((e) => e.title.toLowerCase().includes(q));
  return filterFavorites(entries, chat.favFilters);
}

async function showFavorites(chatId: number, chat: NvChatSession, page: number, messageId?: number): Promise<void> {
  const all = listFavorites(chatId);
  const filtered = currentFavorites(chatId, chat);
  const { slice, page: safePage, pages } = favPage(filtered, page);
  chat.favSnapshot = filtered;
  const f = chat.favFilters;
  const langLabel = f.lang === "ALL" ? "🌐 Toutes" : f.lang === "VF" ? "🇫🇷 VF" : "🇯🇵 VOSTFR";
  const formatLabel = f.format === "ALL" ? "🎞 Tous" : f.format === "saison" ? "📺 Saisons" : f.format === "film" ? "🎬 Films" : "💿 OAV";
  const sortLabel = f.sort === "recent" ? "↕ Récents" : "↕ A→Z";
  const lines: string[] = [`${NV_MARK} ⭐ <b>Favoris</b> — ${filtered.length}/${all.length}`];
  if (chat.favSearchQuery) lines.push(`🔎 « ${esc(chat.favSearchQuery)} »`);
  lines.push(
    `<i>Filtres : ${langLabel} · ${formatLabel} · ${sortLabel} — genres/année/score non publiés par la source.</i>`,
  );
  if (filtered.length === 0) {
    lines.push("", "Aucun favori ici.", "Ouvre une fiche et presse <b>⭐ Ajouter aux favoris</b>.");
  }
  const rows: TgButton[][] = [];
  slice.forEach((e, k) => {
    rows.push([
      { text: truncate(`▶ ${e.title}`, 30), callback_data: encodeCb({ scope: "favopen", index: safePage * 6 + k }) },
      { text: "✖", callback_data: encodeCb({ scope: "favdel", index: safePage * 6 + k }) },
    ]);
  });
  if (pages > 1) {
    const nav: TgButton[] = [];
    if (safePage > 0) nav.push({ text: "◀️", callback_data: encodeCb({ scope: "favpage", page: safePage - 1 }) });
    nav.push({ text: `${safePage + 1}/${pages}`, callback_data: encodeCb({ scope: "favmenu" }) });
    if (safePage < pages - 1) nav.push({ text: "▶️", callback_data: encodeCb({ scope: "favpage", page: safePage + 1 }) });
    rows.push(nav);
  }
  rows.push([
    { text: langLabel, callback_data: encodeCb({ scope: "favset", key: "lang", value: f.lang }) },
    { text: formatLabel, callback_data: encodeCb({ scope: "favset", key: "format", value: f.format }) },
    { text: sortLabel, callback_data: encodeCb({ scope: "favset", key: "sort", value: f.sort }) },
  ]);
  rows.push([
    { text: "🔎 Chercher", callback_data: encodeCb({ scope: "favsearch" }) },
    ...(chat.favSearchQuery ? [{ text: "✖ Effacer recherche" as const, callback_data: encodeCb({ scope: "favmenu" }) }] : []),
  ]);
  rows.push([{ text: "⬅️ Bibliothèque", callback_data: encodeCb({ scope: "library" }) }]);
  const text = lines.join("\n");
  if (messageId) await editScreen(chatId, chat, messageId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
}

// ─────────────────────────────────────────────────────────────────────────────
// 9.32 (phase 6) : 👤 Mon profil — comptes réels + préférences
// ─────────────────────────────────────────────────────────────────────────────

async function showProfile(chatId: number, chat: NvChatSession, messageId?: number): Promise<void> {
  const favCount = listFavorites(chatId).length;
  const watch = listWatch().filter((e) => e.chatId === chatId);
  // 9.53 : profil SCOPÉ au chat (recherches/consultés), comme le reste.
  const history = {
    searches: searchesOf(chatId),
    views: viewsOf(chatId),
    downloads: listDownloadHistory(chatId),
  };
  const stats = nvDeliveryStats();
  const lines: string[] = [`${NV_MARK} 👤 <b>Mon profil</b>`, ""];
  lines.push(kv("⭐", `${favCount} favori(s)`));
  lines.push(kv("🔔", `${watch.length} animé(s) suivi(s) · ${watch.filter((w) => w.notify).length} notifié(s)`));
  lines.push(kv("🕘", `${history.searches.length} recherches · ${history.views.length} consultés · ${history.downloads.length} lots`));
  lines.push(kv("📥", `${stats.links} lien(s) actif(s) · ${fmtMB(stats.totalMB)} au coffre`));
  lines.push("");
  lines.push(kv("🌐", `Langue par défaut : <b>${rtConfig.defaultLang === "VF" ? "🇫🇷 VF" : "🇯🇵 VOSTFR"}</b>`));
  lines.push(kv("🔕", `Notifications : <b>${rtConfig.notify ? "activées" : "désactivées"}</b>`));
  const recent = history.views.slice(0, 3);
  if (recent.length > 0) {
    lines.push("", "<i>Dernières consultations</i>");
    for (const v of recent) lines.push(`• ${esc(cut(v.title, 34))}`);
  }
  const rows: TgButton[][] = [
    [
      { text: "⭐ Favoris", callback_data: encodeCb({ scope: "favmenu" }) },
      { text: "🔔 Suivis", callback_data: encodeCb({ scope: "watchmenu" }) },
    ],
    [
      { text: "🕘 Historique", callback_data: encodeCb({ scope: "hist", tab: "view" }) },
      { text: "⚙️ Paramètres", callback_data: encodeCb({ scope: "settings" }) },
    ],
    [{ text: "⬅️ Bibliothèque", callback_data: encodeCb({ scope: "library" }) }],
  ];
  if (messageId) await editScreen(chatId, chat, messageId, lines.join("\n"), rows);
  else await sendScreen(chatId, chat, lines.join("\n"), rows);
}

// ─────────────────────────────────────────────────────────────────────────────
// 9.26 (phase 3) : 🔥 Trends + 🎲 Random — vivier RÉEL (planning anime-sama)
// ─────────────────────────────────────────────────────────────────────────────

const TRENDS_PER_PAGE = 10;

async function showTrends(chatId: number, chat: NvChatSession, page: number, messageId?: number): Promise<void> {
  const entries = await fetchTrending();
  if (entries.length === 0) {
    // 9.33b : cause RÉELLE affichée (HTTP 404, réseau, structure) — plus
    // jamais un vague « injoignable » sans diagnostic.
    const reason = lastTrendsError() ?? "cause inconnue";
    const text =
      `${NV_MARK} 🔥 <b>Tendances indisponibles</b>\n\n` +
      `La page d'accueil anime-sama n'a pas pu être lue.\n` +
      `Cause : <i>${esc(cut(reason, 90))}</i>\n` +
      `<i>La recherche libre, elle, fonctionne toujours.</i>`;
    if (messageId) await editScreen(chatId, chat, messageId, text, []);
    else await sendScreen(chatId, chat, text, [[{ text: "◆ Menu", callback_data: encodeCb({ scope: "menu" }) }]]);
    return;
  }
  const pages = Math.max(1, Math.ceil(entries.length / TRENDS_PER_PAGE));
  const safePage = Math.max(0, Math.min(page, pages - 1));
  const slice = entries.slice(safePage * TRENDS_PER_PAGE, safePage * TRENDS_PER_PAGE + TRENDS_PER_PAGE);
  // Même mécanisme que la recherche : les boutons ouvrent la fiche via « res ».
  chat.novabox = {
    ...newNovaboxSession("", ""),
    userSearchQuery: "🔥 Trends",
    searchResults: entries.map((e) => ({
      title: e.title,
      subtitle: [e.status, (e.langs ?? []).join("+")].filter(Boolean).join(" · ") || "En diffusion",
      url: e.url,
    })),
  };
  chat.randomPulse = false;
  const buttons: TgButton[] = slice.map((e, k) => ({
    text: truncate(`${safePage * TRENDS_PER_PAGE + k + 1} ▸ ${e.title}`, 34),
    callback_data: encodeCb({ scope: "res", index: entries.indexOf(e) }),
  }));
  const rows: TgButton[][] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  const nav: TgButton[] = [];
  if (safePage > 0) nav.push({ text: "◀️", callback_data: encodeCb({ scope: "trendspage", page: safePage - 1 }) });
  nav.push({ text: `${safePage + 1}/${pages}`, callback_data: encodeCb({ scope: "trends" }) });
  if (safePage < pages - 1) nav.push({ text: "▶️", callback_data: encodeCb({ scope: "trendspage", page: safePage + 1 }) });
  rows.push(nav);
  rows.push([{ text: "🎲 Piocher au hasard", callback_data: encodeCb({ scope: "random" }) }]);
  const start = safePage * TRENDS_PER_PAGE + 1;
  const end = Math.min(entries.length, start + TRENDS_PER_PAGE - 1);
  const text =
    `${NV_MARK} 🔥 <b>Tendances</b>\n` +
    `<i>Animés en cours de diffusion — page d'accueil anime-sama</i>\n` +
    `#${start}–${end} sur ${entries.length} · page ${safePage + 1}/${pages}`;
  if (messageId) await editScreen(chatId, chat, messageId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
}

async function randomPick(chatId: number, chat: NvChatSession, fromId?: number): Promise<void> {
  const pool: TrendEntry[] = await fetchTrending();
  if (pool.length === 0) {
    await api.sendMessage(
      chatId,
      `${NV_MARK} 🎲 <b>Pioche impossible</b> — le vivier (animes en cours de diffusion) est momentanément injoignable.`,
    );
    return;
  }
  const entry = pickRandom(pool, chat.lastRandomPicks);
  if (!entry) return;
  chat.lastRandomPicks.push(entry.url);
  if (chat.lastRandomPicks.length > 6) chat.lastRandomPicks.shift();
  chat.randomPulse = true;
  chat.posterUrl = entry.posterUrl ?? undefined; // connue de la page — zéro requête
  log(`random : ${entry.title}${entry.status ? ` (${entry.status})` : ""}`);
  await selectAnime(chatId, chat, { title: entry.title, url: entry.url }, undefined, undefined, fromId);
}

// ─────────────────────────────────────────────────────────────────────────────
// 9.26 (phase 4) : 🔔 Mes suivis + notifications automatiques
// ─────────────────────────────────────────────────────────────────────────────

/** Cible de suivi de la session : saison sélectionnée, sinon la dernière. */
function watchTargetOf(chat: NvChatSession): {
  title: string; url: string; lang: "VF" | "VOSTFR"; seasonName: string; seasonUrl: string; posterUrl?: string | null;
} | null {
  const novabox = chat.novabox;
  if (!novabox) return null;
  const season = novabox.selectedSeason ?? (novabox.seasons ?? [])[(novabox.seasons ?? []).length - 1];
  if (!season) return null;
  const lang = (novabox.selectedLanguage || "VOSTFR").toUpperCase() === "VF" ? "VF" : "VOSTFR";
  return {
    title: novabox.animeTitle,
    url: novabox.animeUrl,
    lang,
    seasonName: season.name,
    seasonUrl: season.url,
    posterUrl: chat.posterUrl ?? undefined,
  };
}

async function showWatchlist(chatId: number, chat: NvChatSession, messageId?: number): Promise<void> {
  const entries = listWatch();
  chat.watchSnapshot = entries;
  // 9.52 : la cadence effective est visible là où on gère ses suivis.
  const lines: string[] = [
    `${NV_MARK} 🔔 <b>Mes suivis</b> — ${entries.length} · <i>vérif toutes les ${Math.round(WATCH_TICK_MS / 60000)} min</i>`,
    "",
  ];
  if (entries.length === 0) {
    lines.push("Aucun suivi pour l'instant.\nOuvre une fiche et presse <b>🔔 Suivre</b>.");
  } else {
    for (const e of entries.slice(0, 8)) {
      const last = e.lastTotal != null ? `E${String(e.lastTotal).padStart(2, "0")} connu` : "épisodes à relever";
      lines.push(
        `${e.notify ? "🔔" : "🔕"} ${esc(cut(e.title, 28))} · ${langFlag(e.lang)} · ${esc(cut(e.seasonName ?? "—", 18))} · ${last}`,
      );
    }
    if (entries.length > 8) lines.push(`<i>+${entries.length - 8} autres…</i>`);
    if (!rtConfig.notify) lines.push("", "<i>⚠️ Notifications globalement désactivées (⚙️ Paramètres).</i>");
  }
  const rows: TgButton[][] = [];
  entries.slice(0, 8).forEach((e, i) => {
    rows.push([
      { text: truncate(`▶ ${e.title}`, 24), callback_data: encodeCb({ scope: "watchopen", index: i }) },
      { text: e.notify ? "🔔" : "🔕", callback_data: encodeCb({ scope: "watchnotify", index: i }) },
      { text: "✖", callback_data: encodeCb({ scope: "watchdel", index: i }) },
    ]);
  });
  rows.push([{ text: "◆ Menu", callback_data: encodeCb({ scope: "menu" }) }]);
  if (messageId) await editScreen(chatId, chat, messageId, lines.join("\n"), rows);
  else await sendScreen(chatId, chat, lines.join("\n"), rows);
}

/**
 * Notification d'un nouvel épisode RÉELLEMENT disponible (total lu >
 * dernier total connu). Aucune date inventée : on annonce l'épisode et
 * « disponible sur la source », point.
 */
async function sendWatchNotification(chatId: number, update: WatchUpdate, snapshot: WatchEntry[]): Promise<void> {
  const e = update.entry;
  const eps = update.newEpisodes;
  const epsText = eps.length === 1 ? epTag(eps[0]) : `${epTag(eps[0])}–${epTag(eps[eps.length - 1])}`;
  const chat = sessionsOf(chatId);
  chat.watchSnapshot = snapshot;
  const idx = snapshot.findIndex((x) => x.key === e.key);
  const rows: TgButton[][] = [[{ text: "▶ Ouvrir la fiche", callback_data: encodeCb({ scope: "watchopen", index: idx }) }]];
  // 9.52 : l'heure de DÉTECTION (fait observé par le bot) dans le fuseau de
  // l'owner (NV_WATCH_TZ) — pas une date de sortie devinée.
  const stamp = watchStamp(Date.now(), env.watchTz);
  await api.sendMessage(
    chatId,
    `${NV_MARK} 🔔 <b>${esc(cut(e.title, 40))}</b> · ${langFlag(e.lang)} · ${esc(cut(e.seasonName ?? "", 20))}\n` +
      `▶ <b>${epsText}</b> disponible sur la source.\n🕐 repéré à ${stamp}${env.watchTz ? ` (${env.watchTz})` : ""}`,
    inlineKeyboard(rows),
  );
}

// 9.52 : cadence CONFIGURABLE (NV_WATCH_INTERVAL_MIN, bornée [5, 120] min
// dans watchlist.watchTickMs — la source reste protégée).
const WATCH_TICK_MS = watchTickMs(env.watchIntervalMin);
const WATCH_FIRST_TICK_MS = 3 * 60_000;
const WATCH_PACING_MS = 1500;
const WATCH_CHECK_CAP = 10;
let watchBusy = false;

/**
 * Boucle de vérification : relit la page épisodes de chaque suivi (pacing
 * 1,5 s, plafond 10/cycle — jamais de tempête de requêtes), pose la baseline
 * au premier passage, notifie uniquement les PROGRÈS réels, recale en recul
 * sans rien annoncer. Interrupteurs respectés : global (paramètres) ET par
 * suivi (🔔/🔕).
 */
async function watchlistTick(): Promise<void> {
  if (watchBusy || !rtConfig.notify) return;
  watchBusy = true;
  try {
    const all = listWatch();
    const toCheck = all.filter((e) => e.notify && e.seasonUrl).slice(0, WATCH_CHECK_CAP);
    if (toCheck.length === 0) return;
    const updates: WatchUpdate[] = [];
    for (const entry of toCheck) {
      // 9.45 : suivi va — le comptage passe par l'API episodes DLE (une
      // fiche voiranime n'a pas de listes epsJeton) ; les suivis du catalogue
      // par défaut gardent le parseur de page saison.
      const countFn = isVoiranimeEntryUrl(entry.seasonUrl || "")
        ? async (url: string) => {
            const eps = await voiranimeEpisodes(url, entry.lang);
            const n = voiranimeSelectableEpisodes(eps).length;
            return { [1]: new Array(n).fill("") } as Record<number, string[]>;
          }
        : (url: string) => parseEpisodes(url);
      const [u] = await checkWatchUpdates([entry], countFn);
      if (u) updates.push(u);
      await new Promise((r) => setTimeout(r, WATCH_PACING_MS));
    }
    let entries = all;
    for (const u of updates) {
      if (u.newEpisodes.length > 0) {
        await sendWatchNotification(u.entry.chatId, u, entries);
      }
    }
    entries = applyTotals(entries, updates);
    if (updates.some((u) => u.newEpisodes.length > 0)) {
      log(`suivis : ${updates.filter((u) => u.newEpisodes.length > 0).length} notification(s) envoyée(s)`);
    }
  } catch (e: any) {
    log(`boucle suivis : ${String(e?.message || e)}`);
  } finally {
    watchBusy = false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 9.27 (phase 6) : mode INLINE — @nv_bot <query> depuis n'importe quel chat
// ─────────────────────────────────────────────────────────────────────────────

const INLINE_SEARCH_TTL = 5 * 60_000;
const inlineSearchCache = new Map<string, { at: number; items: InlineAnime[] }>();

/** Deadline douce : rend `fallback` si la promesse traîne (inline = rapide). */
async function withDeadline<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  // 9.51 (audit P-5) : le minuteur est ANNULÉ (avant, il restait armé — et
  // la promesse perdante continuait de courir pour rien après la course).
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((r) => {
        timer = setTimeout(() => r(fallback), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Requête inline (owner seul — les autres reçoivent une réponse vide).
 * Réutilise le MÊME moteur que la recherche classique (searchAnime) et le
 * vivier trends. Pagination via next_offset ; cache 5 min ; affiches en
 * best-effort borné (2,2 s, 6 titres, page 1 uniquement).
 */
async function handleInlineQuery(queryId: string, fromId: number, query: string, offset: string): Promise<void> {
  // 9.53 (multi-utilisateurs) : le mode inline est ouvert à tous les
  // utilisateurs NON BANNIS (les guests y accèdent comme aux autres
  // fonctionnalités normales). Un banni reçoit une réponse vide — aucune
  // fuite, aucun message d'erreur qui confirmerait son statut.
  refreshEnv();
  if (fromId && isUserBanned(fromId, Date.now())) {
    await api.answerInlineQuery(queryId, []);
    return;
  }
  const q = query.trim().slice(0, 80);
  try {
    let items: InlineAnime[];
    if (q === "") {
      // Découverte : le vivier RÉEL du planning (jamais de résultats fictifs).
      const trends = await withDeadline(fetchTrending(), 4000, []);
      items = trends.map((e) => ({
        title: e.title,
        url: e.url,
        subtitle: [e.status, (e.langs ?? []).join("+")].filter(Boolean).join(" · ") || "En diffusion",
        ...(e.posterUrl ? { posterUrl: e.posterUrl } : {}),
      }));
    } else if (q.length < 2) {
      await api.answerInlineQuery(queryId, []);
      return;
    } else {
      const key = q.toLowerCase();
      const hit = inlineSearchCache.get(key);
      if (hit && Date.now() - hit.at < INLINE_SEARCH_TTL) {
        items = hit.items;
      } else {
        // 9.37 (P2) : un TIMEOUT n'est pas « aucun résultat » — la réponse
        // part quand même (comportement conservé) mais n'est JAMAIS cachée
        // (sinon les 5 minutes suivantes serviraient un faux vide).
        // 9.42 : le drapeau marche aussi en inline (« va naruto ») — le
        // cache reste indexé sur la requête BRUTE (drapeau compris), donc
        // distinct par catalogue.
        const { source: inlineSource, rest: inlineRest } = parseLeadingSourceFlag(q);
        let resolved = false;
        const results = await withDeadline(
          searchAnime(inlineRest, inlineSource).then((r) => {
            resolved = true;
            return r;
          }),
          7500,
          [] as Awaited<ReturnType<typeof searchAnime>>,
        );
        items = results.map((r: { title: string; subtitle: string; url: string; posterUrl?: string }) => ({
          title: r.title,
          subtitle: r.subtitle || undefined,
          url: r.url,
          ...(r.posterUrl ? { posterUrl: r.posterUrl } : {}),
        }));
        if (resolved) {
          inlineSearchCache.set(key, { at: Date.now(), items });
          if (inlineSearchCache.size > 40) {
            const oldest = inlineSearchCache.keys().next().value;
            if (oldest) inlineSearchCache.delete(oldest);
          }
        } else {
          log(`inline « ${q} » : recherche lente — résultat non caché`);
        }
      }
    }

    const { slice, nextOffset } = inlinePage(items, offset);
    // 9.37 (P2 — vitesse) : réponse IMMÉDIATE. Les affiches DÉJÀ connues
    // (page catalogue / trends — zéro requête) partent avec la réponse ;
    // on n'attend JAMAIS un téléchargement d'affiche avant de répondre
    // (avant : jusqu'à 2,2 s de latence sur CHAQUE première requête).
    // 9.57 (vignettes) : le catalogue SITEMAP ne porte pas d'affiches et le
    // CDN source bloque les récupérateurs de datacenter — chaque vignette
    // passe donc par NOTRE route publique (id = id du résultat, registre
    // rempli ICI, zéro réseau : l'image n'est téléchargée que si Telegram
    // la demande). Sans URL publique : ancien comportement (affiche
    // directe quand elle est connue).
    // 9.60 : résultats PHOTO natifs quand l'URL publique existe — la
    // sélection ENVOIE la vraie affiche (JPEG converti, servie par /p/<id>)
    // au lieu d'un article texte ; la vignette de la liste reste /t/<id>.
    // Registre rempli ICI (zéro réseau : l'image n'est téléchargée/convertie
    // que si Telegram la demande, ou en préchauffage ci-dessous).
    const registeredIds = new Map<string, string>();
    const registerFor = (it: InlineAnime): string => {
      let id = registeredIds.get(it.url);
      if (!id) {
        id = registerThumbSource(it.url, it.posterUrl ?? undefined);
        registeredIds.set(it.url, id);
      }
      return id;
    };
    const photoUrlFor = env.publicUrl
      ? (it: InlineAnime) => posterPublicUrl(env.publicUrl, registerFor(it))
      : undefined;
    // 9.61 : PHOTO CACHÉE prioritaire — file_id Telegram déjà enregistré
    // (lecture cache, ZÉRO réseau) : image hébergée par Telegram, rendu
    // natif du client, aucun appel à /p//t/. Sinon repli 9.60 (photo par
    // URL publique) puis article.
    const storageOk = storageConfigured(env.mediaStorageChatId);
    const cachedPhotoFor = storageOk
      ? (it: InlineAnime) => cachedTgPhoto(tgMediaBotKey, it.url)
      : undefined;
    const thumbnailUrlFor = env.publicUrl
      ? (it: InlineAnime) => thumbPublicUrl(env.publicUrl, registerFor(it))
      : undefined;
    // Dimensions CONNUES (conversions précédentes) — jamais devinées.
    const photoSizeFor = (it: InlineAnime) => posterSizeFor(inlineId(it.url));
    const results = buildInlineResults(slice, botUsername, {
      ...(cachedPhotoFor ? { cachedPhotoFor } : {}),
      ...(photoUrlFor ? { photoUrlFor, thumbnailUrlFor, photoSizeFor } : {}),
    });
    await api.answerInlineQuery(queryId, results as unknown as Record<string, unknown>[], {
      ...(nextOffset ? { next_offset: nextOffset } : {}),
    });
    if ((parseInt(offset, 10) || 0) === 0) {
      log(`inline « ${q} » : ${slice.length} résultat(s)${nextOffset ? " (+suite)" : ""}`);
      // Affiches manquantes : préchargées EN TÂCHE DE FOND (dédup + cache
      // 30 min, jamais d'échec caché) — la requête SUIVANTE les aura,
      // sans jamais avoir ralenti celle-ci.
      // 9.58 : préchauffage des VIGNETTES (octets + cache disque) pour les
      // 6 premiers résultats : quand l'utilisateur CHOISIT un résultat,
      // Telegram relève l'aperçu — l'image répond alors INSTANTANÉMENT
      // (200 + cache 7 j) au lieu de déclencher une résolution à la demande.
      // Sans URL publique (dev), l'ancien préchargement d'affiches suffit.
      runGuarded("préchargement affiches", async () => {
        for (const it of slice.slice(0, 6)) {
          if (env.publicUrl) {
            // 9.60 : préchauffage des MÉDIAS JPEG (affiche pleine + vignette
            // + dimensions) pour les 6 premiers résultats : quand Telegram
            // relève les images (liste) puis quand l'utilisateur CHOISIT un
            // résultat, /t/ et /p/ répondent INSTANTANÉMENT. SÉQUENTIEL :
            // la conversion canvas est CPU (budget 2 CPU/729 Mo — jamais en
            // parallèle), single-flight par id (dédup avec la route).
            await getPosterMedia(registerFor(it));
            // 9.61 : stockage Telegram (file_id) — UNE photo envoyée vers la
            // DESTINATION DE STOCKAGE (jamais la conversation d'un
            // utilisateur), réutilisée ensuite par toutes les recherches
            // (InlineQueryResultCachedPhoto). Backoff interne : un échec ne
            // remartèle pas à chaque requête.
            if (storageOk) {
              await ensureTgPhotoForAnime(tgMediaBotKey, it.url, it.posterUrl ?? undefined, env.mediaStorageChatId, {
                uploadPhoto: (jpeg) =>
                  api.sendPhotoFile(env.mediaStorageChatId, jpeg, { disableNotification: true, protectContent: true }),
              });
            } else {
              log(
                "inline photos : NV_MEDIA_STORAGE_CHAT_ID absent — résultats en photos par URL (crée un canal privé, invite le bot en admin puis règle NV_MEDIA_STORAGE_CHAT_ID)",
              );
            }
          } else if (!it.posterUrl) {
            // 9.57 : le résultat est ENREGISTRÉ (avant, il était jeté — les
            // requêtes suivantes restaient sans vignette pour toujours).
            const poster = await fetchAnimePoster(it.url);
            if (poster) registerThumbSource(it.url, poster);
          }
        }
      });
    }
  } catch (e: any) {
    // Erreur honnête en un seul résultat (jamais de fiche inventée).
    await api.answerInlineQuery(queryId, [
      {
        type: "article",
        id: "nv-error",
        title: "Recherche indisponible",
        description: "Réessaie dans un instant",
        input_message_content: {
          message_text: `${NV_MARK} 🔎 Recherche momentanément indisponible — réessaie.`,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
        },
      },
    ]);
    log(`inline erreur : ${String(e?.message || e)}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 9.32 (phase 5) : 🕘 Historique — recherches, consultés, téléchargements
// ─────────────────────────────────────────────────────────────────────────────

const HIST_PER_TAB = 8;

async function showHistory(chatId: number, chat: NvChatSession, tab: HistoryTab, messageId?: number, confirmClear = false): Promise<void> {
  // 9.53 : onglets SCOPÉS au chat (recherches/consultés aussi — un autre
  // utilisateur ne voit plus les entrées du demandeur).
  const history = {
    searches: searchesOf(chatId),
    views: viewsOf(chatId),
    downloads: listDownloadHistory(chatId),
  };
  // 9.51 (audit F7) : le compteur « Lots » est SCOPÉ au chat comme la
  // liste (avant : total global ≠ liste affichée).
  const tabs: { id: HistoryTab; label: string; count: number }[] = [
    { id: "search", label: "🔎 Recherches", count: history.searches.length },
    { id: "view", label: "👁 Consultés", count: history.views.length },
    { id: "dl", label: "⬇️ Lots", count: history.downloads.length },
  ];
  const safeTab = tabs.some((t) => t.id === tab) ? tab : "view";
  chat.histTab = safeTab;
  const lines: string[] = [`${NV_MARK} 🕘 <b>Historique</b> — ${tabs.map((t) => `${t.count}`).join(" · ")}`];
  const rows: TgButton[][] = [tabs.map((t) => ({ text: `${t.label} (${t.count})`, callback_data: encodeCb({ scope: "hist", tab: t.id }) }))];

  if (confirmClear) {
    lines.push("", "🗑 <b>Effacer tout cet onglet ?</b>", "<i>Action immédiate et irréversible.</i>");
    rows.push([
      { text: "🔴 Effacer", callback_data: encodeCb({ scope: "histclear!" }) },
      { text: "Annuler", callback_data: encodeCb({ scope: "hist", tab: safeTab }) },
    ]);
    rows.push([{ text: "⬅️ Bibliothèque", callback_data: encodeCb({ scope: "library" }) }]);
    const text = lines.join("\n");
    if (messageId) await editScreen(chatId, chat, messageId, text, rows);
    else await sendScreen(chatId, chat, text, rows);
    return;
  }

  if (safeTab === "search") {
    if (history.searches.length === 0) lines.push("", "Aucune recherche enregistrée.");
    else lines.push("", "<i>↻ relance la recherche · ✖ supprime</i>");
    history.searches.slice(0, HIST_PER_TAB).forEach((e) => {
      // 9.51 (audit B5) : identifiant STABLE (at) — l'ajout d'une recherche
      // pendant l'affichage ne décale plus les clics.
      rows.push([
        { text: truncate(`↻ ${e.q}`, 32), callback_data: encodeCb({ scope: "histsearch", at: e.at }) },
        { text: "✖", callback_data: encodeCb({ scope: "histdel", tab: "search", at: e.at }) },
      ]);
    });
  } else if (safeTab === "view") {
    if (history.views.length === 0) lines.push("", "Aucun animé consulté.");
    else lines.push("", "<i>▶ ouvre la fiche · ✖ supprime</i>");
    history.views.slice(0, HIST_PER_TAB).forEach((e) => {
      rows.push([
        { text: truncate(`▶ ${e.title}`, 32), callback_data: encodeCb({ scope: "histopen", at: e.at }) },
        { text: "✖", callback_data: encodeCb({ scope: "histdel", tab: "view", at: e.at }) },
      ]);
    });
  } else {
    // 9.50 : liste SCOPÉE au chat (l'accès aux liens est validé côté
    // serveur, jamais seulement par les boutons) + ouverture des liens.
    const dls = listDownloadHistory(chatId).slice(0, HIST_PER_TAB);
    if (dls.length === 0) lines.push("", "Aucun lot terminé.");
    else lines.push("", "<i>Lots les plus récents — 🔗 ouvre les liens</i>");
    dls.forEach((e) => {
      lines.push(`• ${esc(cut(e.title, 26))} · ${esc(cut(e.season, 14))} · ${langFlag(e.lang)} · ${e.episodes} ép. · ${e.quality}`);
      // 9.51 (audit B5) : un lot qui SE TERMINE pendant l'affichage unshift
      // les entrées — l'indice glissait vers le MAUVAIS lot ; l'`at` est stable.
      rows.push([
        { text: `🔗 ${truncate(cut(e.title, 24), 26)}`, callback_data: encodeCb({ scope: "histdl", at: e.at }) },
      ]);
    });
  }
  if (safeTab !== "dl" && tabs.find((t) => t.id === safeTab)!.count > 0) {
    rows.push([{ text: "🗑 Effacer l'onglet", callback_data: encodeCb({ scope: "histclear" }) }]);
  }
  rows.push([{ text: "⬅️ Bibliothèque", callback_data: encodeCb({ scope: "library" }) }]);
  const text = lines.join("\n");
  if (messageId) await editScreen(chatId, chat, messageId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
}

/**
 * 9.50 (Fast Track — Feature B) : liens d'un ANCIEN lot, épisode par épisode.
 * Propriété vérifiée côté SERVEUR (chatId de l'entrée) ; chaque token est
 * REVALIDÉ au rendu (coffre vivant + fichier présent) : expiré = affiché
 * expiré, jamais de lien fabriqué. Anciens lots sans références : message
 * honnête, métadonnées intactes.
 */
async function showHistoryDl(
  chatId: number,
  chat: NvChatSession,
  /** 9.51 (audit B5) : identifiant stable `at` — ou indice legacy. */
  ref: { at?: number; index?: number },
  page: number,
  messageId?: number,
): Promise<void> {
  const scoped = listDownloadHistory(chatId);
  const entry = ref.at != null ? findDownloadByAt(chatId, ref.at) : scoped[ref.index ?? -1];
  if (!entry) {
    await api.sendMessage(chatId, "◆ Entrée d'historique expirée.");
    return;
  }
  // Scopage propriété — côté serveur, deviner un index ne suffit pas.
  if (entry.chatId != null && Number(entry.chatId) !== Number(chatId)) {
    await api.sendMessage(chatId, "⛔ Ce téléchargement n'est pas accessible depuis ce compte.");
    return;
  }
  const when = new Date(entry.at);
  const dateStr = `${String(when.getDate()).padStart(2, "0")}/${String(when.getMonth() + 1).padStart(2, "0")} ${String(
    when.getHours(),
  ).padStart(2, "0")}:${String(when.getMinutes()).padStart(2, "0")}`;
  const lines: string[] = [
    `${NV_MARK} 🔗 <b>Liens du lot</b>`,
    `<b>${esc(truncate(entry.title, 40))}</b> · ${esc(cut(entry.season, 18))}`,
    `${langFlag(entry.lang)} · ${entry.quality} · ${entry.episodes} ép. livré(s) · ${dateStr}`,
  ];
  const rows: TgButton[][] = [];

  const eps = entry.eps ?? [];
  if (eps.length === 0) {
    lines.push("", "🔗 Liens individuels indisponibles pour ce téléchargement ancien.", "<i>Redemande l'épisode au bot pour un lien frais.</i>");
  } else if (!env.publicUrl) {
    lines.push("", "⚠️ Liens indisponibles : NV_PUBLIC_URL n'est pas configuré.");
  } else {
    // 24 épisodes par écran (2 boutons/rangée), revalidés AU RENDU.
    const PER_PAGE = 24;
    const pages = Math.max(1, Math.ceil(eps.length / PER_PAGE));
    const safePage = Math.max(0, Math.min(page, pages - 1));
    const slice = eps.slice(safePage * PER_PAGE, safePage * PER_PAGE + PER_PAGE);
    const expiredList: number[] = [];
    for (const ref of slice) {
      // 9.51 (audit B4) : PEEK (pur) — afficher un état ne compte plus comme
      // un téléchargement (downloadCount) et ne purge plus le record.
      const alive = !!peekTempDownload(ref.token); // TTL + fichier vérifiés
      if (!alive) {
        expiredList.push(ref.ep);
        continue;
      }
      rows.push([
        { text: `⬇️ E${ref.ep}`, url: episodeUrl(env.publicUrl, ref.token, "dl") },
        { text: `▶️ E${ref.ep}`, url: episodeUrl(env.publicUrl, ref.token, "inline") },
      ]);
    }
    if (expiredList.length > 0) {
      lines.push("", `⏳ Expiré(s) : ${expiredList.map((n) => `E${n}`).join(", ")} — redemande-les au bot.`);
    }
    if ((entry.failedEps ?? []).length > 0) {
      lines.push(`❌ Non livré(s) à l'époque : ${(entry.failedEps ?? []).map((n) => `E${n}`).join(", ")}.`);
    }
    if (pages > 1) {
      lines.push("", `<i>Page ${safePage + 1}/${pages} — ${eps.length} lien(s) au total</i>`);
      const nav: TgButton[] = [];
      if (safePage > 0) nav.push({ text: "⏪", callback_data: encodeCb({ scope: "histdlpage", at: entry.at, index: ref.index, page: safePage - 1 }) });
      if (safePage < pages - 1) nav.push({ text: "⏩", callback_data: encodeCb({ scope: "histdlpage", at: entry.at, index: ref.index, page: safePage + 1 }) });
      if (nav.length > 0) rows.push(nav);
    }
  }
  if (entry.batchId && env.publicUrl) {
    rows.push([{ text: "🌐 Page du lot (tous les épisodes)", url: batchPageUrl(env.publicUrl, entry.batchId) }]);
  }
  rows.push([{ text: "⬅️ Historique", callback_data: encodeCb({ scope: "hist", tab: "dl" }) }]);
  const text = lines.join("\n");
  if (messageId) await editScreen(chatId, chat, messageId, text, rows);
  else await sendScreen(chatId, chat, text, rows);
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

async function sendHelp(chatId: number, fromId?: number): Promise<void> {
  const role = fromId != null ? roleOfFrom(fromId) : "guest";
  const adminLines =
    role === "guest"
      ? ""
      : `\n<b>Administration</b>\n` +
        `👥 /users — utilisateurs · /userinfo &lt;id&gt; — fiche\n` +
        `📊 /stats — statistiques du bot` +
        (role === "owner"
          ? `\n🛡️ /ban &lt;id&gt; [durée] [motif] · /unban &lt;id&gt; — bannissements\n👥 /subadmin &lt;id&gt; on|off — sous-admins\n🗑️ /purgeall — purge globale du coffre`
          : "");
  await api.sendMessage(
    chatId,
    `${NV_MARK} <b>Mode d'emploi</b>\n\n` +
      `⌨️ Le clavier sous le champ de saisie est le menu principal (🔎 Trends 🎲 🔔 …).\n` +
      `1️⃣ Écris le nom d'un animé — <b>langue par défaut : ${rtConfig.defaultLang === "VF" ? "🇫🇷 VF" : "🇯🇵 VOSTFR"}</b> (bascule possible aux écrans saisons).\n` +
      `2️⃣ Choisis les épisodes dans la grille (sélection multiple, <b>Tout</b>, <b>Plage</b> 1-12).\n` +
      `3️⃣ Choisis la qualité — chaque épisode arrive <b>dès qu'il est prêt</b> (lien 30 min).\n` +
      `4️⃣ L'étiquette qualité est <b>vérifiée sur le fichier livré</b>, corrigée si la source ment.\n` +
      `\n🧹 /purge supprime TES fichiers du coffre (jamais ceux des autres).` +
      `\nCommandes : /etat · /purge · /annuler${adminLines}`,
  );
}

async function handleMessage(chatId: number, text: string, fromId: number): Promise<void> {
  const trimmed = text.trim();
  const chat = sessionsOf(chatId);
  const cmd = trimmed.split(/[\s@]/)[0].toLowerCase();
  const role = roleOfFrom(fromId);

  // 9.26 (phase 2) : boutons du CLAVIER PERMANENT — la navigation principale.
  // Chaque bouton est un message texte : on route AVANT tout le reste. La
  // saisie libre (recherche) reste intacte — aucun titre ne vaut exactement
  // ces libellés.
  switch (trimmed) {
    case "🔎 Rechercher": {
      // 9.32 : raccourcis des recherches récentes (faits réels de l'historique).
      const recent = searchesOf(chatId).slice(0, 6);
      if (recent.length === 0) {
        await api.sendMessage(chatId, "🔎 Envoie le <b>nom de l'animé</b> à chercher :");
        return;
      }
      const rows: TgButton[][] = [];
      const buttons = recent.map((e) => ({
        text: truncate(`↻ ${e.q}`, 30),
        callback_data: encodeCb({ scope: "histsearch", at: e.at }),
      }));
      for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
      await sendScreen(chatId, chat, `${NV_MARK} 🔎 <b>Rechercher</b>\n<i>Tes dernières recherches — ou envoie un nouveau titre :</i>`, rows);
      return;
    }
    case "🔥 Trends":
      await showTrends(chatId, chat, 0);
      return;
    case "🎲 Random":
      await randomPick(chatId, chat, fromId);
      return;
    case "📚 Bibliothèque":
      await showLibrary(chatId, chat);
      return;
    case "🔔 Mes suivis":
      await showWatchlist(chatId, chat);
      return;
    case "📥 Téléchargements":
      await showStatus(chatId, chat);
      return;
    case "⚙️ Paramètres":
      await showSettings(chatId, chat, undefined, fromId);
      return;
    case "❔ Aide":
      await sendHelp(chatId, fromId);
      return;
  }

  if (cmd === "/start" || cmd === "/menu") {
    // 9.27 : deep-link du mode inline — /start <slug> ouvre la fiche DIRECTEMENT.
    const payload = (() => {
      try {
        return decodeURIComponent(trimmed.split(/\s+/)[1] || "");
      } catch {
        return "";
      }
    })();
    if (payload && payload !== "inline" && /^[a-z0-9-]{2,60}$/i.test(payload)) {
      const url = `${samaOrigin().replace(/\/?$/, "/")}catalogue/${payload.toLowerCase()}/`;
      await selectAnime(chatId, chat, { title: slugToTitle(payload.toLowerCase()), url }, undefined, undefined, fromId);
      return;
    }
    await showMenu(chatId, chat, undefined, fromId);
    // Accès rapide au mode inline : bouton switch_inline (ouvre le sélecteur
    // de conversation avec @nv_bot pré-rempli). Un message de plus, uniquement
    // à /start — clavier de réponse et clavier inline ne se mélangent pas.
    if (botUsername) {
      await api.sendMessage(
        chatId,
        `${NV_MARK} 🔎 <b>Mode Inline</b>\nÉcris <b>@${esc(botUsername)} naruto</b> dans n'importe quelle conversation — les résultats apparaissent dans ta zone de saisie.`,
        inlineKeyboard([
          [{ text: "🔎 Essayer la recherche Inline", switch_inline_query: "" }],
        ]),
      );
    }
    return;
  }
  if (cmd === "/aide" || cmd === "/help") {
    await sendHelp(chatId, fromId);
    return;
  }
  if (cmd === "/etat" || cmd === "/status") {
    await showStatus(chatId, chat);
    return;
  }
  if (cmd === "/purge") {
    // 9.53 : purge PERSONNELLE — fichiers du coffre attribués au DEMANDEUR
    // (owner, sous-admin ou guest : même règle, mêmes protections).
    await showPurgeConfirm(chatId, chat, fromId);
    return;
  }
  if (cmd === "/purgeall") {
    // 9.53 : purge GLOBALE — OWNER UNIQUEMENT (vérifié côté serveur, un
    // sous-admin ou un guest qui tape la commande est refusé FRANCHEMENT).
    if (role !== "owner") {
      await api.sendMessage(chatId, "⛔ /purgeall est réservée au propriétaire — /purge ne supprime que TES fichiers.");
      return;
    }
    await showPurgeAllConfirm(chatId, chat);
    return;
  }
  if (cmd === "/stats") {
    if (role === "guest") {
      await api.sendMessage(chatId, "⛔ Statistiques réservées aux administrateurs.");
      return;
    }
    await showAdminStats(chatId, chat);
    return;
  }
  if (cmd === "/users") {
    if (role === "guest") {
      await api.sendMessage(chatId, "⛔ Liste des utilisateurs réservée aux administrateurs.");
      return;
    }
    await showUserList(chatId, chat, 0);
    return;
  }
  if (cmd === "/userinfo") {
    if (role === "guest") {
      await api.sendMessage(chatId, "⛔ Fiche utilisateur réservée aux administrateurs.");
      return;
    }
    const target = Number(trimmed.split(/\s+/)[1]);
    if (!/^\d+$/.test(String(trimmed.split(/\s+/)[1] || ""))) {
      await api.sendMessage(chatId, "◆ Usage : <b>/userinfo &lt;id Telegram&gt;</b> (id numérique, cf. /users).");
      return;
    }
    await showUserCard(chatId, chat, target);
    return;
  }
  if (cmd === "/ban") {
    if (role !== "owner") {
      await api.sendMessage(chatId, "⛔ Le bannissement est réservé au propriétaire.");
      return;
    }
    await handleBanCommand(chatId, trimmed, fromId);
    return;
  }
  if (cmd === "/unban") {
    if (role !== "owner") {
      await api.sendMessage(chatId, "⛔ Le débannissement est réservé au propriétaire.");
      return;
    }
    const target = trimmed.split(/\s+/)[1] || "";
    if (!/^\d+$/.test(target)) {
      await api.sendMessage(chatId, "◆ Usage : <b>/unban &lt;id Telegram&gt;</b>");
      return;
    }
    const result = unbanUser(Number(target), [env.ownerId]);
    await api.sendMessage(
      chatId,
      result.ok
        ? `✅ Utilisateur ${target} débanni.`
        : `⚠️ ${result.error}`,
    );
    if (result.ok) log(`unban ${target} par owner ${fromId}`);
    return;
  }
  if (cmd === "/subadmin") {
    if (role !== "owner") {
      await api.sendMessage(chatId, "⛔ La gestion des sous-administrateurs est réservée au propriétaire.");
      return;
    }
    await handleSubAdminCommand(chatId, trimmed);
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
  // 9.29 (terrain) : « @Nvjcabot … » tapé DANS le chat du bot = test du mode
// inline au mauvais endroit — conseil honnête au lieu d'une recherche
// catalogue perdue (terrain : « 0 result(s) for "@Nvjcabot" »). Un username
// Telegram est toujours [A-Za-z0-9_] : aucun échappement regex nécessaire.
if (botUsername && trimmed.toLowerCase().startsWith(`@${botUsername.toLowerCase()}`)) {
  const inlineQuery = trimmed.slice(botUsername.length + 1).trim();
  await api.sendMessage(
    chatId,
    `${NV_MARK} 🔎 <b>Mode Inline</b>\nIl s'utilise dans les <b>autres conversations</b> : tape <b>@${esc(botUsername)} &lt;titre&gt;</b> n'importe où.\n\nIci, envoie simplement le <b>titre</b> de l'animé.`,
    inlineKeyboard([[{ text: "🔎 Essayer la recherche Inline", switch_inline_query: inlineQuery }]]),
  );
  return;
}
// 9.32 : recherche DANS les favoris (saisie texte après « 🔎 Chercher »).
if (chat.awaitFavSearch) {
    chat.awaitFavSearch = false;
    chat.favSearchQuery = trimmed.slice(0, 60);
    await showFavorites(chatId, chat, 0);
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
  // 9.50 (Fast Track — Feature A) : demande DIRECTE (« Black Clover S1 EP106
  // 480p »). Le parseur est STRICT (marqueur d'épisode obligatoire) : un
  // message anodin continue de partir en recherche normale. Les états
  // d'attente (plage, recherche favoris) sont traités AVANT — jamais
  // interceptés.
  const direct = parseDirectRequest(trimmed);
  if (direct) {
    await runDirectDownload(chatId, chat, direct, fromId);
    return;
  }
  await startSearch(chatId, trimmed.slice(0, 80), fromId);
}

/**
 * 9.62 — LIENS TEMPORAIRES pour les FICHIERS REÇUS.
 *
 * Un utilisateur envoie un fichier (zip, mp4, mp3, photo, vocal…) en privé :
 * le bot demande s'il veut des liens temporaires. Panier regroupé : le 1er
 * fichier crée la question, les suivants l'ÉDITENT en place (+1 — N
 * fichiers), fenêtre 2 min. [Générer] → téléchargement SÉQUENTIEL (Bot API,
 * ≤ 20 Mo/fichier — limite DURE mesurée), renommage propre (extension
 * corrigée par les octets réels), puis LE MÊME COFFRE que les épisodes
 * (registerTempDownload : TTL glissante, sidecars anti-crash, purge,
 * attribution owner). Refus honnête pour chaque fichier trop lourd — le
 * reste du panier continue. Aucun fichier n'est conservé sans accord.
 */
interface FileBasket {
  items: BasketItem[];
  questionMsgId: number;
  fromId: number;
  timer: NodeJS.Timeout;
}

const fileBaskets = new Map<number, FileBasket>();

/**
 * 9.62c : clavier du panier. Bot API : une édition SANS reply_markup RETIRE
 * les boutons — le 1er fichier envoyait la question PUIS l'éditait sans
 * clavier : les boutons disparaissaient en moins d'une seconde (retour
 * terrain). Toute édition du panier renvoie TOUJOURS ce clavier ; le 1er
 * fichier n'édite plus rien du tout (rien n'a changé).
 */
function basketKeyboard(): { inline_keyboard: TgButton[][] } {
  return inlineKeyboard([
    [{ text: "🔗 Générer les liens", callback_data: encodeCb({ scope: "flgo" }) }],
    [{ text: "✖️ Annuler", callback_data: encodeCb({ scope: "flno" }) }],
  ]);
}

/**
 * Ferme le panier d'un chat. 9.62b (retour terrain) : l'édition est
 * ESSENTIELLE et RETIRE LES BOUTONS — un panier fermé ne doit JAMAIS laisser
 * des boutons morts à l'écran (l'utilisateur cliquait, la porte anti-flood
 * pouvait ignorer l'édition non essentielle : RIEN ne se passait). Si
 * l'édition échoue vraiment, un NOUVEAU message part.
 */
async function closeFileBasket(chatId: number, text: string): Promise<void> {
  const basket = fileBaskets.get(chatId);
  if (!basket) return;
  clearTimeout(basket.timer);
  fileBaskets.delete(chatId);
  const edited = await api
    .editMessageText(chatId, basket.questionMsgId, text, { inline_keyboard: [] }, true)
    .catch(() => false);
  if (!edited) await api.sendMessage(chatId, text).catch(() => {});
}

/**
 * Fichier reçu en privé → panier. 1er fichier : question + boutons
 * [Générer N lien(s)] [Annuler]. Suivants : question éditée, fenêtre
 * relancée. Panier plein (20) : fichier signalé ignoré. file_size > 20 Mo :
 * le fichier reste listé (⚠️) et sera refusé honnêtement à la génération.
 */
async function handleIncomingFile(chatId: number, msg: TgMessage, fromId: number): Promise<void> {
  const att = attachmentOf(msg);
  if (!att) return;
  const tooBig = (att.sizeBytes ?? 0) > TG_FILE_MAX_BYTES;
  let basket = fileBaskets.get(chatId);
  if (basket && basket.fromId !== fromId) {
    // Chat privé : cas marginal (changement de compte en cours de route) —
    // on ferme l'ancien panier SANS conserver ses fichiers, repart à zéro.
    await closeFileBasket(chatId, "⏹️ Panier fermé — aucun fichier conservé.");
    basket = undefined;
  }
  let extra: string | undefined;
  if (basket && basket.items.length >= BASKET_MAX_ITEMS) {
    extra = `⚠️ Panier plein (${BASKET_MAX_ITEMS}) — ${basketItemLabel(att)} ignoré : génère d'abord les liens courants.`;
  } else if (basket) {
    basket.items.push({ att, tooBig });
  } else {
    basket = { items: [{ att, tooBig }], questionMsgId: 0, fromId, timer: undefined as unknown as NodeJS.Timeout };
    fileBaskets.set(chatId, basket);
    const question = await api
      .sendMessage(chatId, basketQuestionText(basket.items, getLinkTtlMinutes()), basketKeyboard())
      .catch(() => null);
    if (!question) {
      fileBaskets.delete(chatId);
      return;
    }
    basket.questionMsgId = question.message_id;
  }
  // Fenêtre du panier : 2 min sans nouveau fichier → fermeture honnête.
  if (basket.timer) clearTimeout(basket.timer);
  basket.timer = setTimeout(() => {
    basket!.timer = undefined as unknown as NodeJS.Timeout;
    void closeFileBasket(chatId, "⏹️ Panier fermé (5 min sans nouveau fichier) — aucun fichier conservé. Renvoie un fichier pour recommencer.");
  }, BASKET_WINDOW_MS);
  basket.timer.unref?.();
  // 9.62c : édition UNIQUEMENT si quelque chose a changé (fichier ajouté ou
  // panier plein) — le 1er fichier vient d'être ENVOYÉ avec le bon texte :
  // l'éditer immédiatement retirait les boutons (reply_markup absent).
  // Les éditions suivantes renvoient TOUJOURS le clavier.
  if (basket.questionMsgId && (basket.items.length > 1 || extra)) {
    await api
      .editMessageText(chatId, basket.questionMsgId, basketQuestionText(basket.items, getLinkTtlMinutes(), extra), basketKeyboard())
      .catch(() => {});
  }
}

/**
 * Traite UN item du panier : getFile → octets → type réel → renommage →
 * coffre. SÉQUENTIEL par construction (appelé dans la boucle de génération).
 * Rend TOUJOURS un outcome (jamais d'exception : un fichier défaillant ne
 * bloque pas le reste du panier).
 */
async function processBasketItem(item: BasketItem, fromId: number, taken: ReadonlySet<string>): Promise<BasketOutcome> {
  const att = item.att;
  const label = basketItemLabel(att);
  if (item.tooBig) {
    return {
      name: label,
      ok: false,
      reason: `trop volumineux (${att.sizeBytes != null ? fmtMB(att.sizeBytes / 1e6) : "?"} — limite Telegram Bot API : 20 Mo)`,
    };
  }
  const ref = await api.getFile(att.fileId);
  if (!ref?.file_path) {
    // getFile refuse : > 20 Mo (réalité) ou file_id expiré — honnête.
    log(`fichiers reçus : getFile refusé pour « ${label} » (limite 20 Mo ou file_id expiré)`);
    return { name: label, ok: false, reason: "indisponible côté Telegram (trop volumineux > 20 Mo ou expiré)" };
  }
  const bytes = await api.downloadTgFile(ref.file_path, TG_FILE_MAX_BYTES);
  if (!bytes) {
    log(`fichiers reçus : téléchargement échoué pour « ${label} » (réseau)`);
    return { name: label, ok: false, reason: "téléchargement échoué (réseau)" };
  }
  const sniffed = await sniffFileType(bytes);
  const finalName = dedupeFileName(
    finalizeIncomingName({ originalName: att.fileName, sniffed, kind: att.kind }),
    taken,
  );
  // Écriture tmp → coffre (moveFile : déplacement atomique, aucun débris).
  const tmpPath = path.join(os.tmpdir(), `nv_in_${Date.now()}_${Math.random().toString(16).slice(2)}`);
  try {
    fs.writeFileSync(tmpPath, bytes);
    const rec = registerTempDownload(tmpPath, finalName, {
      moveFile: true,
      ownerTgId: fromId,
      ...(sniffed ? { mimeType: sniffed.mime } : {}),
    });
    return { name: finalName, ok: true, url: rec.downloadUrl, sizeBytes: rec.sizeBytes };
  } catch (e: unknown) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    return { name: finalName, ok: false, reason: `coffre indisponible (${truncate(String((e as { message?: string })?.message || e), 90)})` };
  }
}

/**
 * [🔗 Générer] : traite le panier SÉQUENTIELLEMENT (édition de progression),
 * livre les liens du coffre (TTL glissante — même maison que les épisodes)
 * et refuse honnêtement chaque échec. Panier consommé (une seule fois).
 */
async function generateFileLinks(chatId: number, messageId: number, fromId: number, callbackId?: string): Promise<void> {
  const basket = fileBaskets.get(chatId);
  if (!basket) {
    // 9.62b : ESSENTIEL + boutons retirés + repli nouveau message — un clic
    // sur un panier expiré ne doit jamais être un silence.
    const expired = "⏹️ Panier expiré — renvoie le fichier pour recommencer.";
    const edited = await api.editMessageText(chatId, messageId, expired, { inline_keyboard: [] }, true).catch(() => false);
    if (!edited) await api.sendMessage(chatId, expired).catch(() => {});
    return;
  }
  if (basket.fromId !== fromId) {
    if (callbackId) await api.answerCallbackQuery(callbackId, "Ce panier n'est pas le tien");
    return;
  }
  clearTimeout(basket.timer);
  fileBaskets.delete(chatId);
  if (!env.publicUrl) {
    await api
      .editMessageText(chatId, basket.questionMsgId, "⚠️ Liens indisponibles : NV_PUBLIC_URL n'est pas configuré — aucun fichier conservé. Règle-la pour activer les liens web.")
      .catch(() => {});
    return;
  }
  const n = basket.items.length;
  await api.editMessageText(chatId, basket.questionMsgId, `⏳ Préparation des ${n} lien(s)… (0/${n})`).catch(() => {});
  const outcomes: BasketOutcome[] = [];
  const taken = new Set<string>();
  let done = 0;
  for (const item of basket.items) {
    outcomes.push(await processBasketItem(item, fromId, taken));
    done++;
    // Progression éditée — espacée (garde flood de tg.ts en dernier recours).
    if (done < n && (n <= 6 || done % 3 === 0)) {
      await api.editMessageText(chatId, basket.questionMsgId, `⏳ Préparation des ${n} lien(s)… (${done}/${n})`).catch(() => {});
    }
  }
  // essential=true : si l'édition est gelée, un NOUVEAU message part —
  // l'utilisateur VOIT toujours ses liens (jamais un silence inexpliqué).
  const finalText = basketResultText(outcomes, getLinkTtlMinutes());
  const edited = await api.editMessageText(chatId, basket.questionMsgId, finalText, { inline_keyboard: [] }, true).catch(() => false);
  if (!edited) {
    const sent = await api.sendMessage(chatId, finalText).then(
      () => true,
      () => false,
    );
    if (!sent) {
      // 9.62b : le SEUL cas de silence restant est loggé CRITIQUE (diagnostic
      // terrain : édit ET nouveau message refusés par Telegram).
      log(`fichiers reçus : CRITIQUE — livraison impossible (chat ${chatId}, ${outcomes.length} résultat(s))`);
      return;
    }
  }
  for (const o of outcomes.filter((x) => !x.ok)) {
    log(`fichiers reçus : échec « ${o.name} » — ${o.reason ?? "?"}`);
  }
  if (outcomes.some((o) => o.ok)) {
    log(`fichiers reçus : ${outcomes.filter((o) => o.ok).length}/${outcomes.length} lien(s) généré(s) (chat ${chatId})`);
  }
}

/**
 * 9.53 : les callbacks portent l'identité du CLIQUEUR (from.id) — chaque
 * action sensible est vérifiée CÔTÉ SERVEUR (banni refusé en amont par
 * dispatchUpdate ; admin/owner vérifiés ici — un callback forgé ou un bouton
 * residual d'un ancien message ne contourne JAMAIS les permissions).
 */
async function handleCallback(chatId: number, messageId: number, data: string, callbackId: string, fromId: number): Promise<void> {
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
          await selectAnime(chatId, chat, { title: chosen.title, url: chosen.url }, undefined, undefined, fromId);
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
        await startBatch(chatId, chat, cb.quality, messageId, fromId);
        return;
      case "back":
        await api.answerCallbackQuery(callbackId);
        if (cb.to === "res") {
          if ((chat.novabox?.searchResults ?? []).length > 1) await startSearch(chatId, chat.novabox?.userSearchQuery || "anime");
          else await showMenu(chatId, chat, messageId, fromId);
        } else if (cb.to === "lang" || cb.to === "sez") {
          await showSeasons(chatId, chat);
        } else {
          await showEpisodeGrid(chatId, chat, 0, messageId);
        }
        return;
      case "menu":
        await api.answerCallbackQuery(callbackId);
        await showMenu(chatId, chat, messageId, fromId);
        return;
      case "status":
        await api.answerCallbackQuery(callbackId);
        await showStatus(chatId, chat, messageId);
        return;
      case "purge":
        await api.answerCallbackQuery(callbackId);
        await showPurgeConfirm(chatId, chat, fromId, messageId);
        return;
      case "purge!":
        await api.answerCallbackQuery(callbackId, "Purge…");
        await runPurge(chatId, chat, messageId, fromId);
        return;
      case "purgeall":
        // OWNER uniquement — un callback forgé par un autre utilisateur est
        // refusé ICI, côté serveur (le bouton n'est même pas affiché ailleurs).
        if (!isOwner(fromId)) {
          await api.answerCallbackQuery(callbackId, "⛔ Réservé au propriétaire");
          return;
        }
        await api.answerCallbackQuery(callbackId);
        await showPurgeAllConfirm(chatId, chat, messageId);
        return;
      case "purgeall!":
        if (!isOwner(fromId)) {
          await api.answerCallbackQuery(callbackId, "⛔ Réservé au propriétaire");
          return;
        }
        await api.answerCallbackQuery(callbackId, "Purge globale…");
        await runPurgeAll(chatId, messageId, fromId);
        return;
      case "keyboard":
        await api.answerCallbackQuery(callbackId);
        await api.sendMessageWithReplyMarkup(chatId, "◆ Clavier de navigation activé.", menuReplyMarkup());
        return;
      case "hidekb":
        await api.answerCallbackQuery(callbackId, "Clavier masqué (/start le ré-affiche)");
        await api.sendMessageWithReplyMarkup(chatId, "◆ Clavier masqué — <b>/start</b> le ré-affiche.", hiddenReplyMarkup());
        return;
      case "settings":
        await api.answerCallbackQuery(callbackId);
        await showSettings(chatId, chat, messageId, fromId);
        return;
      case "setlang":
        // 9.53 : réglage GLOBAL (tous les utilisateurs) → admins seulement.
        if (!isAdmin(fromId)) {
          await api.answerCallbackQuery(callbackId, "⛔ Réglage global — administrateurs uniquement");
          return;
        }
        rtConfig.defaultLang = cb.lang;
        saveSettings(rtConfig);
        await api.answerCallbackQuery(callbackId, `Langue par défaut : ${cb.lang}`);
        await showSettings(chatId, chat, messageId, fromId);
        return;
      case "notify":
        if (!isAdmin(fromId)) {
          await api.answerCallbackQuery(callbackId, "⛔ Réglage global — administrateurs uniquement");
          return;
        }
        rtConfig.notify = !rtConfig.notify;
        saveSettings(rtConfig);
        await api.answerCallbackQuery(callbackId, rtConfig.notify ? "Notifications activées" : "Notifications désactivées");
        await showSettings(chatId, chat, messageId, fromId);
        return;
      case "library":
        await api.answerCallbackQuery(callbackId);
        await showLibrary(chatId, chat, messageId);
        return;
      case "trends":
        await api.answerCallbackQuery(callbackId);
        await showTrends(chatId, chat, 0, messageId);
        return;
      case "trendspage":
        await api.answerCallbackQuery(callbackId);
        await showTrends(chatId, chat, cb.page, messageId);
        return;
      case "random":
        await api.answerCallbackQuery(callbackId, "🎲 Autre pioche…");
        await randomPick(chatId, chat, fromId);
        return;
      case "watch": {
        const target = watchTargetOf(chat);
        if (!target) {
          await api.answerCallbackQuery(callbackId, "Aucune saison à suivre");
          return;
        }
        const { added } = addWatch(listWatch(), { ...target, chatId, notify: true });
        await api.answerCallbackQuery(
          callbackId,
          added ? `Suivi : ${truncate(target.seasonName, 24)} (notifications activées)` : "Déjà suivi",
        );
        // Ré-affiche l'écran courant (bouton → état réel).
        if (chat.total > 0 && chat.novabox?.selectedSeason) await showEpisodeGrid(chatId, chat, 0, messageId);
        else await showSeasons(chatId, chat);
        return;
      }
      case "unwatch": {
        const target = watchTargetOf(chat);
        if (!target) {
          await api.answerCallbackQuery(callbackId);
          return;
        }
        const { removed } = removeWatch(listWatch(), watchKey(target.url, target.lang, target.seasonName));
        await api.answerCallbackQuery(callbackId, removed ? "Suivi retiré" : "Ce n'était pas suivi");
        if (chat.total > 0 && chat.novabox?.selectedSeason) await showEpisodeGrid(chatId, chat, 0, messageId);
        else await showSeasons(chatId, chat);
        return;
      }
      case "watchopen": {
        const snapshot = chat.watchSnapshot ?? listWatch();
        const entry = snapshot[cb.index];
        await api.answerCallbackQuery(callbackId);
        if (entry) {
          // La fiche s'ouvre dans la LANGUE du suivi.
          await selectAnime(chatId, chat, { title: entry.title, url: entry.url }, entry.lang, undefined, fromId);
        } else {
          await api.sendMessage(chatId, "◆ Ce suivi n'existe plus — affiche 🔔 Mes suivis à nouveau.");
        }
        return;
      }
      case "watchdel": {
        const snapshot = chat.watchSnapshot ?? listWatch();
        const entry = snapshot[cb.index];
        if (!entry) {
          await api.answerCallbackQuery(callbackId);
          return;
        }
        removeWatch(listWatch(), entry.key);
        await api.answerCallbackQuery(callbackId, "Suivi retiré");
        await showWatchlist(chatId, chat, messageId);
        return;
      }
      case "watchnotify": {
        const snapshot = chat.watchSnapshot ?? listWatch();
        const entry = snapshot[cb.index];
        if (!entry) {
          await api.answerCallbackQuery(callbackId);
          return;
        }
        const { on } = toggleWatchNotify(listWatch(), entry.key);
        await api.answerCallbackQuery(callbackId, on ? "🔔 Notifications activées" : "🔕 Notifications coupées");
        await showWatchlist(chatId, chat, messageId);
        return;
      }
      case "fav": {
        const novabox = chat.novabox;
        if (!novabox) {
          await api.answerCallbackQuery(callbackId, "Ouvre d'abord une fiche");
          return;
        }
        const { added } = addFavorite({
          chatId,
          title: novabox.animeTitle,
          url: novabox.animeUrl,
          posterUrl: chat.posterUrl ?? null,
          lang: (novabox.selectedLanguage || "VOSTFR").toUpperCase() === "VF" ? "VF" : "VOSTFR",
          format: formatFromSeasonName(novabox.selectedSeason?.name),
        });
        await api.answerCallbackQuery(callbackId, added ? "⭐ Ajouté aux favoris" : "Déjà en favori");
        await showSeasons(chatId, chat);
        return;
      }
      case "unfav": {
        const novabox = chat.novabox;
        if (!novabox) {
          await api.answerCallbackQuery(callbackId);
          return;
        }
        removeFavorite(chatId, novabox.animeUrl);
        await api.answerCallbackQuery(callbackId, "Retiré des favoris");
        await showSeasons(chatId, chat);
        return;
      }
      case "favmenu":
        await api.answerCallbackQuery(callbackId);
        chat.awaitFavSearch = false;
        await showFavorites(chatId, chat, 0, messageId);
        return;
      case "favpage":
        await api.answerCallbackQuery(callbackId);
        await showFavorites(chatId, chat, cb.page, messageId);
        return;
      case "favopen": {
        const entry = chat.favSnapshot?.[cb.index];
        await api.answerCallbackQuery(callbackId);
        if (entry) await selectAnime(chatId, chat, { title: entry.title, url: entry.url }, entry.lang, undefined, fromId);
        else await api.sendMessage(chatId, "◆ Favori expiré — réaffiche la liste.");
        return;
      }
      case "favdel": {
        const entry = chat.favSnapshot?.[cb.index];
        if (!entry) {
          await api.answerCallbackQuery(callbackId);
          return;
        }
        removeFavorite(chatId, entry.url);
        await api.answerCallbackQuery(callbackId, "Retiré des favoris");
        await showFavorites(chatId, chat, 0, messageId);
        return;
      }
      case "favset": {
        // Filtres RÉELS : cycle langue / format / tri (les autres ne sont pas
        // publiés par la source — jamais présentés comme fonctionnels).
        const cycle = (arr: string[], cur: string): string => arr[(arr.indexOf(cur) + 1) % arr.length];
        if (cb.key === "lang") chat.favFilters.lang = cycle(["ALL", "VF", "VOSTFR"], chat.favFilters.lang) as FavFilters["lang"];
        if (cb.key === "format") chat.favFilters.format = cycle(["ALL", "saison", "film", "oav"], chat.favFilters.format) as FavFilters["format"];
        if (cb.key === "sort") chat.favFilters.sort = cycle(["recent", "alpha"], chat.favFilters.sort) as FavFilters["sort"];
        await api.answerCallbackQuery(callbackId, "Filtre mis à jour");
        await showFavorites(chatId, chat, 0, messageId);
        return;
      }
      case "favsearch":
        chat.awaitFavSearch = true;
        await api.answerCallbackQuery(callbackId, "Envoie le titre cherché");
        await api.sendMessage(chatId, "🔎 Chercher DANS tes favoris — envoie un mot du titre (ou /annuler) :");
        return;
      case "hist":
        await api.answerCallbackQuery(callbackId);
        await showHistory(chatId, chat, cb.tab, messageId);
        return;
      case "histopen": {
        // 9.51 (audit B5) : `at` stable si présent, indice legacy sinon (les
        // VIEUX boutons restent cliquables — dégradation gracieuse).
        const entry = cb.at != null ? findViewByAt(cb.at) : listHistory().views[cb.index ?? -1];
        await api.answerCallbackQuery(callbackId);
        if (entry) await selectAnime(chatId, chat, { title: entry.title, url: entry.url }, undefined, undefined, fromId);
        else await api.sendMessage(chatId, "◆ Entrée d'historique expirée.");
        return;
      }
      case "histsearch": {
        const entry = cb.at != null ? findSearchByAt(cb.at) : listHistory().searches[cb.index ?? -1];
        await api.answerCallbackQuery(callbackId);
        if (entry) await startSearch(chatId, entry.q);
        else await api.sendMessage(chatId, "◆ Recherche expirée.");
        return;
      }
      case "histdl":
        await api.answerCallbackQuery(callbackId);
        await showHistoryDl(chatId, chat, { at: cb.at, index: cb.index }, 0, messageId);
        return;
      case "histdlpage":
        await api.answerCallbackQuery(callbackId);
        await showHistoryDl(chatId, chat, { at: cb.at, index: cb.index }, cb.page, messageId);
        return;
      case "histdel": {
        const removed =
          cb.at != null && cb.tab
            ? deleteHistoryByAt(cb.tab, cb.at)
            : deleteHistoryItem(chat.histTab ?? "view", cb.index ?? -1);
        await api.answerCallbackQuery(callbackId, removed ? "Supprimé" : "Déjà supprimé");
        await showHistory(chatId, chat, chat.histTab ?? "view", messageId);
        return;
      }
      case "histclear":
        await api.answerCallbackQuery(callbackId);
        await showHistory(chatId, chat, chat.histTab ?? "view", messageId, true);
        return;
      case "histclear!": {
        // L'onglet courant est porté par le callback « hist » précédent ;
        // on efface les TROIS onglets. 9.53 : effacement SCOPÉ au chat du
        // demandeur — les entrées des autres utilisateurs survivent.
        const cleared = clearHistoryOf(chatId);
        const total = cleared.views + cleared.searches + cleared.downloads;
        await api.answerCallbackQuery(callbackId, total > 0 ? `${total} entrée(s) effacée(s)` : "Rien à effacer");
        await showHistory(chatId, chat, "view", messageId);
        return;
      }
      case "profile":
        await api.answerCallbackQuery(callbackId);
        await showProfile(chatId, chat, messageId);
        return;
      case "watchmenu":
        await api.answerCallbackQuery(callbackId);
        await showWatchlist(chatId, chat, messageId);
        return;
      case "dlretry": {
        const retry = chat.retryFailed;
        if (!retry || retry.episodes.length === 0) {
          await api.answerCallbackQuery(callbackId, "Plus rien à relancer");
          return;
        }
        await api.answerCallbackQuery(callbackId, `Relance de ${retry.episodes.length} épisode(s)…`);
        chat.selected = new Set(retry.episodes);
        chat.retryFailed = undefined;
        await startBatch(chatId, chat, retry.quality, undefined, fromId);
        return;
      }
      case "userlist":
      case "userpage":
        // 9.53 : navigation ADMIN — re-vérifiée ici (bouton forgé = refus).
        if (!isAdmin(fromId)) {
          await api.answerCallbackQuery(callbackId, "⛔ Réservé aux administrateurs");
          return;
        }
        await api.answerCallbackQuery(callbackId);
        await showUserList(chatId, chat, cb.scope === "userpage" ? cb.page : 0, messageId);
        return;
      case "userstats":
        if (!isAdmin(fromId)) {
          await api.answerCallbackQuery(callbackId, "⛔ Réservé aux administrateurs");
          return;
        }
        await api.answerCallbackQuery(callbackId);
        await showAdminStats(chatId, chat, messageId);
        return;
      case "flgo":
        // 9.62b : retour VISUEL immédiat — le clic est pris en compte avant
        // même le premier téléchargement (jamais l'impression d'un bouton mort).
        await api.answerCallbackQuery(callbackId, "⏳ Génération des liens…");
        await generateFileLinks(chatId, messageId, fromId, callbackId);
        return;
      case "flno":
        await api.answerCallbackQuery(callbackId, "Annulé — rien n'est conservé");
        await closeFileBasket(chatId, "✖️ Annulé — aucun fichier conservé.");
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

// ─────────────────────────────────────────────────────────────────────────────
// HTTP interne : santé, file (dashboard) et COFFRE /api/media/download/<token>
// (portage du handler Nebula : TTL glissant, page de garde navigateur,
// ?dl=1 fichier brut, ?inline=true lecture, requêtes Range)
// 9.51 (audit 4.1/4.2) : le serveur vit dans botserver.ts, avec ses
// dépendances INJECTÉES — il devient testable unitairement (routes /b/,
// /d/, ranges, landing) sans Telegram ni moteur réel.
// ─────────────────────────────────────────────────────────────────────────────

const server = startBotServer({
  mediaPort: env.mediaPort,
  publicUrl: env.publicUrl,
  getTempDownload,
  touchTempDownload,
  getBatchManifest,
  recentJobs: nvRecentJobs,
  listTempRecords,
  log,
  // 9.57 : vignettes inline — servies par CE serveur (route publique /t/:id),
  // résolution+cache via thumbs.ts (registre rempli à la construction des
  // résultats inline).
  getThumb: (id) => getThumbBytes(id),
  getPosterMedia: (id) => getPosterMedia(id),
  // 9.54 : annonces du dashboard — envoi via l'API Telegram de CE bot
  // (api.sendMessage). Le texte est déjà assemblé/échappé par le superviseur ;
  // ici on retourne juste {ok, error} pour la réponse interne.
  sendAnnouncement: async (chatId, text) => {
    try {
      await api.sendMessage(chatId, text);
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: String(err?.message || err).slice(0, 200) };
    }
  },
  // 9.53 : User Manager — les actions passent par le serveur interne
  // (127.0.0.1), proxifié par le SUPERVISEUR derrière SA session owner.
  // Toutes les vérifications de rôle/propriétaire sont refaites ICI.
  userManager: {
    listUsers: () => {
      const records = listTempRecords();
      return userViews(env.ownerId, subAdminIds).map((u) => {
        const mine = records.filter((r) => r.ownerTgId === u.tgId);
        return {
          ...u,
          favorites: countFavoritesOf(u.tgId),
          watch: countWatchOf(u.tgId),
          tempFiles: {
            count: mine.length,
            mb: Math.round(mine.reduce((acc, r) => acc + (r.sizeMB || 0), 0) * 10) / 10,
            active: mine.filter((r) => jobIsActive(r.jobId)).length,
          },
        };
      });
    },
    ban: (tgId, kind, minutes, reason) => {
      // Le propriétaire ne peut pas être banni (vérifié dans banUser).
      const until = kind === "temp" && minutes ? Date.now() + minutes * 60_000 : undefined;
      return banUser(tgId, { kind, since: Date.now(), ...(until ? { until } : {}), ...(reason ? { reason } : {}), by: Number(env.ownerId) || undefined }, [env.ownerId]);
    },
    unban: (tgId) => unbanUser(tgId, [env.ownerId]),
    subadmin: (tgId, on) => setSubAdmin(tgId, on),
    wipe: (tgId) => {
      const result = wipeUserPersonalData(tgId, [env.ownerId], {
        removeFavoritesOf,
        removeWatchOf,
        wipeHistoryOf,
      });
      // La session mémoire du chat privé de l'utilisateur est fermée aussi
      // (données volatiles de navigation — rien de persistant).
      sessions.delete(tgId);
      return { ok: true, report: result as unknown as Record<string, unknown> };
    },
  },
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

/**
 * 9.30 (terrain 13/12) : trois boots d'affilée bloqués sur « getMe
 * indisponible (jeton/réseau ?) » — le log ne disait PAS lequel des deux.
 * Maintenant chaque échec porte sa CAUSE exacte : jeton rejeté (401/404 —
 * le remedy est nv/.env), flood Telegram (429), autre HTTP, ou réseau.
 * La boucle ne meurt jamais (politique anti-crash inchangée).
 */
async function connectForever(): Promise<void> {
  let delay = 3000;
  while (!stopping) {
    let me: { id: number; username?: string; first_name?: string } | null = null;
    let reason = "réseau injoignable";
    try {
      me = await api.getMe();
    } catch (e: any) {
      if (e instanceof TelegramError) {
        if (e.httpStatus === 401 || e.httpStatus === 404) {
          reason = `jeton REJETÉ (HTTP ${e.httpStatus}) — vérifie NV_TELEGRAM_TOKEN dans ${nvEnvFile()} (nv env)`;
        } else if (e.httpStatus === 429) {
          reason = `flood Telegram — ${e.message}`;
        } else {
          reason = `HTTP ${e.httpStatus} — ${String(e.message).slice(0, 80)}`;
        }
      } else {
        reason = String(e?.message || e).slice(0, 80);
      }
    }
    if (me) {
      botUsername = me.username ?? "";
      log(
        `bot Telegram connecté : @${botUsername || "?"} (owner ${env.ownerId} · ${subAdminIds.length} sous-admin(s) · accès public, bannis refusés)`,
      );
      return;
    }
    log(`getMe indisponible : ${reason} — nouvel essai dans ${Math.round(delay / 1000)} s`);
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 60_000);
  }
}

async function main(): Promise<void> {
  await connectForever();
  log(`mode lien : ${env.publicUrl ? env.publicUrl : "envoi direct seul (< 45 Mo)"}`);
  await api.setMyCommands(BOT_COMMANDS);
  log(`commandes enregistrées (${BOT_COMMANDS.length})`);
  // 9.39 : préchauffage du catalogue (sitemap : TOUT le site en UNE
  // requête) en tâche de fond — la 1re recherche de l'owner est déjà
  // complète (terrain : la page catalogue est paginée, ~46 fiches/page).
  runGuarded("préchauffage catalogue", async () => {
    const n = await warmSamaCatalog();
    if (n > 0) log(`catalogue prêt : ${n} fiches (sitemap)`);
  });
  // 9.26 (phase 4) : surveillance des suivis — premier passage à 3 min (pose
  // des baselines), puis toutes les 30 min (pacing interne, plafonné).
  setTimeout(() => void watchlistTick(), WATCH_FIRST_TICK_MS).unref();
  setInterval(() => void watchlistTick(), WATCH_TICK_MS);
  log(`suivis : ${listWatch().length} animé(s) sous surveillance (vérification toutes les ${Math.round(WATCH_TICK_MS / 60000)} min${env.watchTz ? ` · fuseau ${env.watchTz}` : ""})`);
  // 9.51 (audit B1 — P1.A) : backoff sur échecs de polling CONSÉCUTIFS.
  // Avant : pollUpdates avalait toute erreur → la boucle tournait à vide en
  // rafale (réseau coupé = une requête HTTPS par tour) SANS une ligne de log.
  // Maintenant : cause loggée (1er échec puis 1 fois sur 10), pause
  // exponentielle 3 s → 60 s, rétablissement annoncé. L'ordre des updates et
  // la gestion d'offset restent dans pollUpdates, inchangés — un échec
  // passager n'arrête JAMAIS le bot.
  let pollFails = 0;
  while (!stopping) {
    let updates: TgUpdate[] | null = null;
    try {
      updates = await api.pollUpdates(25);
    } catch (e: any) {
      updates = null;
      pollFails += 1;
      const delay = nextPollDelayMs(pollFails);
      if (pollFails === 1 || pollFails % 10 === 0) {
        log(`getUpdates échec n°${pollFails} — ${truncate(String(e?.message || e), 90)} (pause ${Math.round(delay / 1000)} s)`);
      }
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }
    if (pollFails > 0) {
      log(`getUpdates rétabli après ${pollFails} échec(s) consécutif(s)`);
      pollFails = 0;
    }
    for (const update of updates) {
      dispatchUpdate(update);
    }
  }
}

/**
 * 9.37 (P1 — réactivité) : répartition CONTRÔLÉE des updates.
 *
 * Avant : `await processUpdate()` — un seul update long (un LOT entier :
 * minutes) gelait getUpdates : plus AUCUNE réponse, même aux requêtes
 * inline d'autres conversations. Maintenant :
 *   - requête inline → tâche de fond (elles n'ont AUCUN état de chat) ;
 *   - message/callback → FILE FIFO PAR CHAT : l'ordre dans un chat est
 *     STRICTEMENT conservé (même cohérence d'état qu'avant), et un lot
 *     détaché (9.37 startBatch) ne bloque plus rien ;
 *   - plafond par chat (40 en attente) : un utilisateur qui martèle ne
 *     peut pas empiler un travail illimité — update abandonné + log ;
 *   - chaque tâche capture ses erreurs : RIEN ne remonte à la boucle.
 *
 * Pas de concurrence non maîtrisée : au plus UNE tâche par chat s'exécute,
 * les requêtes inline n'écrivent que des caches partagés (recherche,
 * catalogue, affiches) et les envois Telegram restent sérialisés (tg.ts).
 */
const chatTaskChains = new Map<number, Promise<void>>();
const chatPendingCount = new Map<number, number>();
const MAX_CHAT_PENDING = 40;

function runGuarded(label: string, task: () => Promise<void>): void {
  void (async () => {
    try {
      await task();
    } catch (e: any) {
      log(`erreur ${label} : ${String(e?.message || e)}`);
    }
  })();
}

function enqueueChatTask(chatId: number, task: () => Promise<void>): void {
  const pending = chatPendingCount.get(chatId) ?? 0;
  if (pending >= MAX_CHAT_PENDING) {
    log(`file ${chatId} saturée (${pending} en attente) — update abandonné`);
    return;
  }
  chatPendingCount.set(chatId, pending + 1);
  const prev = chatTaskChains.get(chatId) ?? Promise.resolve();
  const run = async () => {
    try {
      await task();
    } catch (e: any) {
      log(`erreur update : ${String(e?.message || e)}`);
    } finally {
      const rest = Math.max(0, (chatPendingCount.get(chatId) ?? 1) - 1);
      if (rest === 0) chatPendingCount.delete(chatId); // 9.53 : pas de fuite par chat
      else chatPendingCount.set(chatId, rest);
    }
  };
  const next = prev.then(run, run);
  chatTaskChains.set(chatId, next);
  void next.then(() => {
    if (chatTaskChains.get(chatId) === next) chatTaskChains.delete(chatId);
  });
}

/**
 * 9.37 (P1) : double-tap sur un callback de LANCEMENT (dl/dlretry) — le
 * second press à < 1,2 s est un doublon (le lot tourne déjà) : ignoré et
 * le spinner est refermé. Les autres callbacks (pagination…) gardent leur
 * comportement inchangé.
 */
const lastLaunchTap = new Map<number, { data: string; at: number }>();
function isDuplicateLaunch(chatId: number, data: string): boolean {
  const now = Date.now();
  const last = lastLaunchTap.get(chatId);
  lastLaunchTap.set(chatId, { data, at: now });
  if (lastLaunchTap.size > 64) {
    const oldest = lastLaunchTap.keys().next().value;
    if (oldest !== undefined) lastLaunchTap.delete(oldest);
  }
  return Boolean(last && last.data === data && now - last.at < 1200);
}

let bannedSeen = 0;
let bannedLastLogAt = 0;

/**
 * 9.53 (multi-utilisateurs) : LA PORTE du bot.
 *   - OWNER / sous-admins / guests : tous servis (fonctionnalités normales) ;
 *   - BANNIS (temporaire non expiré ou permanent) : refusés AVANT tout
 *     traitement — message, callback, inline — vérification SERVEUR, jamais
 *     un simple masquage de boutons. Le bannissement survit aux
 *     redémarrages (nv/data/users.json) et expire automatiquement.
 * L'identité observée (prénom/username) alimente le registre (User Manager) ;
 *     les utilisateurs inconnus (chats de service) restent ignorés.
 */
function dispatchUpdate(update: TgUpdate): void {
  refreshEnv(); // rôles à chaud (NV_AUTHORIZED_USERS modifié sans redémarrage)
  if (update.inline_query) {
    const q = update.inline_query;
    runGuarded("inline", () =>
      handleInlineQuery(q.id, q.from?.id ?? 0, q.query ?? "", q.offset ?? ""),
    );
    return;
  }
  const from = update.message?.from ?? update.callback_query?.from;
  const fromId = from?.id;
  const chatId = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id;
  if (fromId == null || chatId == null) return; // identité inconnue : ignoré
  const ban = isUserBanned(fromId, Date.now());
  if (ban) {
    // 9.51 (audit P-4, conservé) : un bot public est scanné en continu —
    // une ligne par update noyait le ring buffer. Compteur + fenêtre 60 s.
    bannedSeen += 1;
    const now = Date.now();
    if (now - bannedLastLogAt > 60_000) {
      const remaining = ban.until ? ` — expire ${new Date(ban.until).toISOString()}` : " — permanent";
      log(`refusé : ${bannedSeen} update(s) d'utilisateur(s) banni(s) en 60 s${remaining}`);
      bannedSeen = 0;
      bannedLastLogAt = now;
    }
    return;
  }
  touchUser(from ?? { id: fromId }); // registre (identité + activité, throttlé)
  if (update.callback_query?.data) {
    const cb = update.callback_query;
    const data: string = cb.data || "";
    const decoded = decodeCb(data);
    if (decoded && (decoded.scope === "dl" || decoded.scope === "dlretry") && isDuplicateLaunch(chatId, data)) {
      void api.answerCallbackQuery(cb.id); // referme le spinner, aucune action double
      return;
    }
    enqueueChatTask(chatId, () =>
      handleCallback(chatId, cb.message?.message_id ?? 0, data, cb.id, fromId),
    );
    return;
  }
  if (update.message?.text) {
    enqueueChatTask(chatId, () => handleMessage(chatId, update.message!.text!, fromId));
    return;
  }
  // 9.62 : FICHIER REÇU en chat privé (zip, vidéo, audio, photo…) →
  // proposition de liens temporaires (panier). Jamais en groupe (bruit) et
  // jamais depuis un autre bot (boucle). La pièce jointe est extraite et
  // validée côté module PUR (attachmentOf) — file_size optionnel n'est pas
  // une vérité : l'échec de getFile tranche (limite Bot API 20 Mo).
  if (update.message && update.message.chat?.type === "private" && !from?.is_bot) {
    const msg = update.message;
    enqueueChatTask(chatId, () => handleIncomingFile(chatId, msg, fromId));
  }
}

void main();

