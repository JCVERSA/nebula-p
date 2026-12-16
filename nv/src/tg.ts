/**
 * nv — adaptateur Telegram Bot API, NATIF (fetch Node 20, zéro dépendance) :
 * long polling getUpdates, sendMessage/editMessageText (claviers inline),
 * answerCallbackQuery, sendDocument (multipart). Aucun framework — c'est la
 * partie « légère » demandée : ~150 lignes, aucune installation.
 */

const API_BASE = "https://api.telegram.org";

/**
 * 9.55 (identité visuelle) : emojis custom Telegram — le transform est
 * centralisé ICI, à la dernière étape (texte HTML prêt à envoyer), donc
 * AUCUN écran n'est à modifier. Voir emoji.ts (registre sémantique,
 * configuration NV_CUSTOM_EMOJIS, garanties et repli de secours).
 */
import { applyCustomEmojis, customEmojiMarkupIn, stripCustomEmojiDeep } from "./emoji.js";

export interface TgButton {
  text: string;
  callback_data?: string;
  url?: string;
  /** 9.27 (phase 6) : bouton « passer en inline » — pré-remplit @bot dans la saisie. */
  switch_inline_query?: string;
}

export interface TgMessage {
  message_id: number;
  chat: { id: number; type?: string };
  text?: string;
  /**
   * 9.62 : pièces jointes ENTRANTES (fichiers envoyés AU bot). Optionnelles
   * — TgMessage sert aussi aux messages SORTANTS (réponses Telegram).
   */
  document?: TgFileMeta;
  video?: TgFileMeta & { duration?: number; width?: number; height?: number };
  audio?: TgFileMeta & { duration?: number };
  voice?: { file_id: string; duration?: number; mime_type?: string };
  video_note?: { file_id: string; length?: number; duration?: number };
  photo?: TgPhotoSize[];
  /** Albums : les fichiers groupés partagent ce champ. */
  media_group_id?: string;
}

/** 9.62 : fichier Telegram entrant (document, vidéo, audio). */
export interface TgFileMeta {
  file_id: string;
  file_size?: number;
  file_name?: string;
  mime_type?: string;
}

/** 9.62 : taille d'une photo (plus grande = meilleure qualité). */
export interface TgPhotoSize {
  file_id: string;
  width?: number;
  height?: number;
}

/** 9.62 : réponse getFile (file_path temporaire — valable ≥ 1 h). */
export interface TgFileRef {
  file_id: string;
  file_unique_id?: string;
  file_size?: number;
  file_path?: string;
}

export interface TgCallbackQuery {
  id: string;
  data?: string;
  message?: TgMessage;
  from?: TgUserLite;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage & { from?: TgUserLite };
  callback_query?: TgCallbackQuery;
  /** 9.27 (phase 6) : requête inline « @nv_bot <query> » dans un chat quelconque. */
  inline_query?: {
    id: string;
    from?: TgUserLite;
    query?: string;
    offset?: string;
  };
}

/** 9.53 (multi-utilisateurs) : identité Telegram minimale d'un update. */
export interface TgUserLite {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  /** 9.62 : vrai pour un compte BOT — les fichiers des bots sont ignorés (boucle). */
  is_bot?: boolean;
}

export class TelegramError extends Error {
  constructor(
    message: string,
    public readonly method: string,
    public readonly httpStatus: number,
  ) {
    super(message);
  }
}

export function inlineKeyboard(rows: TgButton[][]): { inline_keyboard: TgButton[][] } {
  return { inline_keyboard: rows.filter((r) => r.length > 0) };
}

/**
 * 9.28 (terrain 13/12) : « Too Many Requests: retry after 11 » non géré —
 * un message de LIEN pouvait être perdu sur un lot (flood Telegram).
 * Parse PUR du délai annoncé par Telegram (secondes → ms), borné [1 s, 20 s].
 */
/**
 * 9.51 (audit B1 — P1.A) : délai de pause après N échecs de polling
 * CONSÉCUTIFS. Exponentiel 3 s → 60 s, plafonné — un réseau coupé ne produit
 * plus une requête par tour de boucle. Pur et testé.
 */
export function nextPollDelayMs(consecutiveFailures: number): number {
  const fails = Math.max(1, Math.floor(consecutiveFailures));
  return Math.min(3000 * 2 ** Math.min(fails - 1, 5), 60_000);
}

/**
 * 9.51 (audit B2 — P1.B) : fetch avec délai d'annulation — pur et injectable
 * (fetchImpl) pour les tests. Un socket noir ne peut plus geler un appel à
 * vie ; l'annulation rejette (AbortError), l'appelant décide.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function parseRetryAfterMs(description: string): number {
  const m = /retry after (\d+)/i.exec(String(description || ""));
  const sec = m ? parseInt(m[1], 10) : 3;
  return Math.min(Math.max(sec, 1), 20) * 1000;
}

/**
 * 9.26 (phase 2) : clavier de RÉPONSE permanent (le menu principal du bot —
 * boutons toujours visibles sous le champ de saisie, togglables par le bouton
 * clavier natif de Telegram). `resize_keyboard` pour le mobile,
 * `is_persistent` pour qu'il reste affiché pendant le scroll.
 */
export type ReplyMarkup =
  | { keyboard: TgButton[][]; resize_keyboard: boolean; is_persistent?: boolean }
  | { remove_keyboard: true };

/** Le menu principal du bot (8 actions, 2 par rangée — mobile-first). */
export const NV_MENU_BUTTONS: TgButton[][] = [
  [{ text: "🔎 Rechercher" }, { text: "🔥 Trends" }],
  [{ text: "🎲 Random" }, { text: "📚 Bibliothèque" }],
  [{ text: "🔔 Mes suivis" }, { text: "📥 Téléchargements" }],
  [{ text: "⚙️ Paramètres" }, { text: "❔ Aide" }],
];

export function menuReplyMarkup(): ReplyMarkup {
  return { keyboard: NV_MENU_BUTTONS, resize_keyboard: true, is_persistent: true };
}

export function hiddenReplyMarkup(): ReplyMarkup {
  return { remove_keyboard: true };
}

/**
 * 9.56 (emojis custom — création du set) : un sticker à téléverser.
 * Statique uniquement : WebP 100×100 (core.telegram.org/api/stickers).
 */
export interface TgStickerUpload {
  /** Contenu du fichier (petit : construit en mémoire, la file d'envoi reste sérialisée). */
  data: Buffer;
  /** Nom de fichier ASCII sûr (ex. search.webp). */
  fileName: string;
  /** 1-20 emoji associés (recherche dans le sélecteur) — DOIT être un emoji valide. */
  emojiList: string[];
  /** 0-20 mots-clés, ≤ 64 caractères au total. */
  keywords?: string[];
}

/**
 * 9.56 : corps multipart multi-fichiers (Buffer — les stickers custom font
 * quelques Ko, nul besoin du streaming de sendDocument). Champs texte +
 * fichiers nommés (référencés via attach:// dans le JSON des InputSticker).
 */
export function multipartBody(
  boundary: string,
  fields: Record<string, string>,
  files: { name: string; filename: string; contentType: string; data: Buffer }[],
): Buffer {
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        "utf8",
      ),
    );
  }
  for (const f of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.contentType}\r\n\r\n`,
        "utf8",
      ),
    );
    parts.push(f.data);
    parts.push(Buffer.from("\r\n", "utf8"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  return Buffer.concat(parts);
}

export class TelegramApi {
  private offset = 0;
  /**
   * 9.37 (P2) : file_id Telegram par URL d'affiche — un envoi réussi par URL
   * fournit un file_id ; le renvoyer fait servir la photo par Telegram
   * SANS retélécharger l'URL (réponse plus rapide, moins de requêtes).
   * Plafond mémoire 200 (FIFO) ; en cas de file_id refusé → repli URL.
   */
  private readonly photoFileIds = new Map<string, string>();

  constructor(private readonly token: string) {}

  /**
   * 9.28 : file d'ENVOI sérialisée — Telegram limite les messages/seconde
   * (terrain : 429 sur les liens d'un lot). Les sendMessage sont espacés
   * d'au moins SEND_SPACING_MS ; les ÉDITIONS restent hors file (débit
   * distinct et déjà tolérant d'échec).
   */
  private sendChain: Promise<unknown> = Promise.resolve();
  private lastSendAt = 0;
  private static readonly SEND_SPACING_MS = 1100;
  /** Upload 50 Mo max — délai généreux (5 min) : lenteur ≠ échec. */
  private static readonly SEND_DOCUMENT_TIMEOUT_MS = 300_000;
  /**
   * 9.38 (terrain : ~70 « Telegram flood — nouvel essai (editMessageText) »
   * d'affilée) : les ÉDITIONS partaient hors budget — Telegram compte edits
   * ET sends dans le même débit par chat. Désormais :
   *   - gel : après UN 429 sur une édition, toutes les éditions suivantes
   *     sont SILENCIEUSEMENT ignorées pendant le retry_after annoncé (elles
   *     sont toutes non essentielles : progression, rafraîchissement — les
   *     LIENS et réponses restent prioritaires via la file d'envoi) ;
   *   - espacement minimal (300 ms) entre éditions ;
   *   - une édition ignorée rend true (« rien à faire ») : l'appelant ne
   *     retombe JAMAIS sur un sendMessage de secours qui aggraverait le
   *     flood (le contenu réapparaît à l'édition suivante).
   */
  private editsFrozenUntil = 0;
  /** 9.46 : trace (throttle 5 s) des éditions ignorées — sinon un écran
   *  gelé par la porte anti-flood est indétectable dans les logs. */
  private lastDroppedEditLogAt = 0;
  private lastEditAt = 0;
  private static readonly EDIT_MIN_SPACING_MS = 300;

  private editGate(): boolean {
    const now = Date.now();
    if (now < this.editsFrozenUntil) return false;
    if (now - this.lastEditAt < TelegramApi.EDIT_MIN_SPACING_MS) return false;
    this.lastEditAt = now;
    return true;
  }

  private logDroppedEdit(): void {
    const now = Date.now();
    if (now - this.lastDroppedEditLogAt > 5000) {
      this.lastDroppedEditLogAt = now;
      console.warn(
        "[nv] édition ignorée (gel/espacement anti-flood) — l'écran se rafraîchira au prochain affichage",
      );
    }
  }

  private freezeEdits(description: string): void {
    const wait = parseRetryAfterMs(description);
    this.editsFrozenUntil = Math.max(this.editsFrozenUntil, Date.now() + wait);
    console.warn(
      `[nv] Telegram flood — éditions gelées ${Math.round(wait / 1000)} s (débit laissé aux réponses et liens)`,
    );
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const wait = Math.max(0, TelegramApi.SEND_SPACING_MS - (Date.now() - this.lastSendAt));
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      try {
        return await task();
      } finally {
        this.lastSendAt = Date.now();
      }
    };
    const next = this.sendChain.then(run, run);
    this.sendChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async call<T = any>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> {
    const attempt = async (p: Record<string, unknown>): Promise<T> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`${API_BASE}/bot${this.token}/${method}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(p),
          signal: controller.signal,
        });
        const data: { ok?: boolean; result?: T; description?: string } | null = await res
          .json()
          .catch(() => null);
        if (!res.ok || !data?.ok) {
          throw new TelegramError(
            String(data?.description ?? `HTTP ${res.status}`),
            method,
            res.status,
          );
        }
        return data.result as T;
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      return await attempt(params);
    } catch (e: any) {
      // 9.28 : flood Telegram → on RESPECTE le délai annoncé, puis UN seul
      // nouvel essai (jamais de boucle).
      const flood =
        e instanceof TelegramError &&
        (e.httpStatus === 429 || /too many requests/i.test(e.message));
      if (flood) {
        // 9.39 : une ÉDITION floodée ne retente PAS — gel immédiat de
        // TOUTES les éditions pendant le retry_after (la progression n'est
        // pas essentielle ; le débit reste aux liens et aux réponses).
        // Terrain : ~80 « Telegram flood (editMessageText) » en cascade —
        // chaque édition payait un retry de 10-11 s pour rien.
        if (method === "editMessageText" || method === "editMessageCaption") {
          const w = parseRetryAfterMs(e.message);
          this.editsFrozenUntil = Math.max(this.editsFrozenUntil, Date.now() + w);
          console.warn(
            `[nv] Telegram flood — éditions gelées ${Math.round(w / 1000)} s (débit laissé aux réponses et liens)`,
          );
          throw e; // le catch de l'appelant rend « rien à faire » (true)
        }
        const wait = parseRetryAfterMs(e.message);
        console.warn(
          `[nv] Telegram flood — nouvel essai dans ${Math.round(wait / 1000)} s (${method})`,
        );
        await new Promise((r) => setTimeout(r, wait));
        return await attempt(params);
      }
      // 9.55 : le bot n'est PAS éligible aux emojis custom (owner sans
      // Premium, bot sans username Fragment) → Telegram rejette le message
      // entier (« can't parse entities »). UN SEUL renvoi de secours avec
      // le markup retiré (repli Unicode, texte intégralement conservé) —
      // jamais de boucle ; si le rejet vient d'ailleurs, l'erreur remonte
      // normalement. Ce markup ne part QUE si des ids sont configurés :
      // sans NV_CUSTOM_EMOJIS ce chemin est mort.
      if (
        e instanceof TelegramError &&
        e.httpStatus === 400 &&
        /can.t parse entities/i.test(String(e.message)) &&
        customEmojiMarkupIn(params)
      ) {
        console.warn(
          "[nv] emojis custom refusés par Telegram (owner sans Premium / bot sans username Fragment) — repli Unicode immédiat (NV_CUSTOM_EMOJIS)",
        );
        return await attempt(stripCustomEmojiDeep(params) as Record<string, unknown>);
      }
      throw e;
    }
  }

  async getMe(): Promise<{ id: number; username?: string; first_name?: string }> {
    return this.call("getMe", {});
  }

  /**
   * Long polling — PROPAGE les erreurs (9.51, audit B1) : l'ancien catch
   * muet rendait [] pour un réseau coupé comme pour un long-poll vide, et la
   * boucle appelante redémarrait en rafale sans UNE ligne de log. Maintenant
   * l'appelant (main) voit l'échec, logge la cause et applique un backoff.
   * L'offset et l'ordre des updates restent gérés ici, inchangés.
   */
  async pollUpdates(timeoutSec = 25): Promise<TgUpdate[]> {
    const result = await this.call<TgUpdate[]>(
      "getUpdates",
      {
        offset: this.offset,
        timeout: timeoutSec,
        allowed_updates: ["message", "callback_query", "inline_query"],
      },
      (timeoutSec + 10) * 1000,
    );
    for (const update of result) this.offset = Math.max(this.offset, update.update_id + 1);
    return result;
  }

  async sendMessage(
    chatId: number,
    text: string,
    keyboard?: { inline_keyboard: TgButton[][] },
  ): Promise<TgMessage> {
    return this.enqueue(() =>
      this.call("sendMessage", {
        chat_id: chatId,
        text: applyCustomEmojis(text), // 9.55 : identité visuelle (no-op sans ids)
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...(keyboard ? { reply_markup: keyboard } : {}),
      }),
    );
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    keyboard?: { inline_keyboard: TgButton[][] },
    essential = false,
  ): Promise<boolean> {
    // 9.47 : un écran de NAVIGATION (essential) gelé par la porte rend
    // false → l'appelant retombe sur un NOUVEAU message (l'utilisateur
    // VOIT l'écran) ; les éditions non essentielles restent ignorées.
    if (!this.editGate()) {
      if (essential) return false;
      this.logDroppedEdit(); // 9.46 : visible, jamais muet
      return true; // gel/espacement : édition non essentielle, ignorée
    }
    try {
      await this.call("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: applyCustomEmojis(text), // 9.55 : identité visuelle (no-op sans ids)
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...(keyboard ? { reply_markup: keyboard } : {}),
      });
      return true;
    } catch (e: any) {
      const description = String(e?.message || "");
      // « message is not modified » — édition trop rapprochée : ignorer.
      if (description.includes("message is not modified")) return true;
      // 9.38 : flood → GEL des éditions (jamais de repli sendMessage qui
      // surchargerait encore — l'écran sera rafraîchi à la prochaine).
      if (
        e instanceof TelegramError &&
        (e.httpStatus === 429 || /too many requests/i.test(description))
      ) {
        this.freezeEdits(description);
        return !essential; // 9.47 : essential → repli sendMessage
      }
      return false;
    }
  }

  /**
   * Menu de commandes (le « / » de Telegram) — P2 owner 13/12 : « les commandes
   * ne s'affichent pas quand on tape / ». Enregistre la liste visible dans
   * l'autocomplete et le bouton ☰.
   */
  async setMyCommands(commands: { command: string; description: string }[]): Promise<void> {
    try {
      await this.call("setMyCommands", { commands });
    } catch {
      // non bloquant (old Bot API, flood…) — le bot reste utilisable.
    }
  }

  /**
   * 9.26 : message portant le CLAVIER DE RÉPONSE (pose ou retire le menu
   * permanent). Un message ne peut pas mixer clavier de réponse et clavier
   * inline — d'où cette méthode dédiée (les écrans interactifs restent inline).
   */
  async sendMessageWithReplyMarkup(
    chatId: number,
    text: string,
    markup: ReplyMarkup,
  ): Promise<TgMessage> {
    return this.enqueue(() =>
      this.call("sendMessage", {
        chat_id: chatId,
        text: applyCustomEmojis(text), // 9.55 : identité visuelle (no-op sans ids)
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: markup,
      }),
    );
  }

  /**
   * 9.27 (phase 6) : VRAI mode Inline Bot API — répond à une requête inline
   * (résultats affichés dans la zone de saisie de l'utilisateur). Délai court
   * (10 s max côté Telegram) : l'appelant borne déjà la recherche.
   */
  async answerInlineQuery(
    inlineQueryId: string,
    results: Record<string, unknown>[],
    opts?: { next_offset?: string; cache_time?: number },
  ): Promise<boolean> {
    try {
      await this.call(
        "answerInlineQuery",
        {
          inline_query_id: inlineQueryId,
          // 9.55 : identité visuelle sur le HTML des résultats inline
          // (no-op sans ids). 9.60 : les résultats PHOTO portent leur
          // texte dans `caption` — même transformation (les captions sont
          // du HTML parse_mode, comme message_text).
          results: results.map((r) => {
            const imc = (r as { input_message_content?: { message_text?: unknown } })
              .input_message_content;
            if (imc && typeof imc.message_text === "string") {
              return {
                ...r,
                input_message_content: {
                  ...imc,
                  message_text: applyCustomEmojis(imc.message_text),
                },
              };
            }
            const cap = (r as { caption?: unknown }).caption;
            if (typeof cap === "string") {
              return { ...r, caption: applyCustomEmojis(cap) };
            }
            return r;
          }),
          ...(opts?.next_offset ? { next_offset: opts.next_offset } : {}),
          cache_time: opts?.cache_time ?? 300,
        },
        10_000,
      );
      return true;
    } catch (e: any) {
      // Requête expirée (l'utilisateur a tapé trop vite) : silencieux.
      console.warn(`[nv] inline : réponse refusée — ${e?.message || e}`);
      return false;
    }
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    try {
      await this.call(
        "answerCallbackQuery",
        { callback_query_id: callbackQueryId, ...(text ? { text } : {}) },
        10_000,
      );
    } catch {}
  }

  /**
   * 9.62 : métadonnées d'un fichier REÇU (file_id → file_path temporaire,
   * valable ≥ 1 h). Rend null si Telegram refuse (limite Bot API : 20 Mo —
   * « file is too big », ou file_id expiré) : l'appelant répond honnêtement.
   */
  async getFile(fileId: string): Promise<TgFileRef | null> {
    try {
      return await this.enqueue(() => this.call<TgFileRef>("getFile", { file_id: fileId }));
    } catch {
      return null; // 400 « file is too big » / réseau : AU-DESSUS de 20 Mo
    }
  }

  /**
   * 9.62 : octets d'un fichier via file/bot<token>/<file_path>. Plafond
   * VÉRIFIÉ sur les octets réels (jamais sur un content-length déclaratif).
   * Rend null (réseau, HTTP ≠ 2xx, vide, > maxBytes) — pas d'exception.
   */
  async downloadTgFile(
    filePath: string,
    maxBytes: number,
    timeoutMs = 60_000,
  ): Promise<Buffer | null> {
    try {
      const res = await this.enqueue(() =>
        fetchWithTimeout(
          `${API_BASE}/file/bot${this.token}/${filePath}`,
          { method: "GET" } as RequestInit,
          timeoutMs,
        ),
      );
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0 || buf.length > maxBytes) return null;
      return buf;
    } catch {
      return null;
    }
  }

  /**
   * 9.25 (refonte Premium Dark) : affiche d'un animé envoyée PAR URL —
   * c'est Telegram qui télécharge l'image (aucune dépendance, aucun binaire).
   * Rend null si Telegram refuse l'URL (image absente/injoignable) : l'appelant
   * retombe sur une carte texte — jamais d'écran cassé.
   */
  /**
   * 9.61 : affiche envoyée PAR FICHIER LOCAL (multipart — JPEG déjà
   * normalisé par le pipeline thumbs.ts). Sert UNIQUEMENT au stockage des
   * affiches dans la destination configurée (NV_MEDIA_STORAGE_CHAT_ID) pour
   * obtenir un file_id réutilisable en INLINE — jamais dans la conversation
   * d'un utilisateur. Rend le message Telegram (photo[].file_id) ou jette
   * une TelegramError (permissions, 429 déjà géré par multipartCall : UN
   * nouvel essai après retry_after, jamais de boucle).
   */
  async sendPhotoFile(
    chatId: number | string,
    jpeg: Buffer,
    opts?: { caption?: string; disableNotification?: boolean; protectContent?: boolean },
  ): Promise<TgMessage> {
    const fields: Record<string, string> = { chat_id: String(chatId) };
    if (opts?.caption) {
      fields.caption = applyCustomEmojis(opts.caption); // 9.55 : identité visuelle (no-op sans ids)
      fields.parse_mode = "HTML";
    }
    if (opts?.disableNotification) fields.disable_notification = "true";
    if (opts?.protectContent) fields.protect_content = "true";
    return (await this.multipartCall(
      "sendPhoto",
      fields,
      [{ name: "photo", filename: "poster.jpg", contentType: "image/jpeg", data: jpeg }],
      30_000,
    )) as unknown as TgMessage;
  }

  async sendPhotoUrl(
    chatId: number,
    photoUrl: string,
    caption: string,
    keyboard?: { inline_keyboard: TgButton[][] },
  ): Promise<TgMessage | null> {
    // 9.37 (P2) : file_id connu → envoi instantané (zéro re-téléchargement).
    const fileId = this.photoFileIds.get(photoUrl);
    if (fileId) {
      try {
        return await this.enqueue(() =>
          this.call<TgMessage>("sendPhoto", {
            chat_id: chatId,
            photo: fileId,
            caption: applyCustomEmojis(caption), // 9.55 : identité visuelle (no-op sans ids)
            parse_mode: "HTML",
            ...(keyboard ? { reply_markup: keyboard } : {}),
          }),
        );
      } catch {
        // file_id expiré/invalide → repli URL (comportement d'origine).
      }
    }
    try {
      const message = await this.enqueue(() =>
        this.call<TgMessage>("sendPhoto", {
          chat_id: chatId,
          photo: photoUrl,
          caption: applyCustomEmojis(caption), // 9.55 : identité visuelle (no-op sans ids)
          parse_mode: "HTML",
          ...(keyboard ? { reply_markup: keyboard } : {}),
        }),
      );
      // Mémorise le file_id de la plus grande taille renvoyé par Telegram.
      const sizes = (message as { photo?: Array<{ file_id?: string; width?: number }> }).photo;
      const best = Array.isArray(sizes) ? sizes[sizes.length - 1]?.file_id : undefined;
      if (typeof best === "string" && best.length > 0) {
        this.photoFileIds.set(photoUrl, best);
        if (this.photoFileIds.size > 200) {
          const oldest = this.photoFileIds.keys().next().value;
          if (oldest !== undefined) this.photoFileIds.delete(oldest);
        }
      }
      return message;
    } catch {
      return null;
    }
  }

  /** Édition de la légende d'un message photo (l'écran vivant d'une fiche). */
  async editMessageCaption(
    chatId: number,
    messageId: number,
    caption: string,
    keyboard?: { inline_keyboard: TgButton[][] },
    essential = false,
  ): Promise<boolean> {
    // 9.47 : voir editMessageText — navigation ≠ progression.
    if (!this.editGate()) {
      if (essential) return false;
      return true; // gel/espacement : édition non essentielle, ignorée
    }
    try {
      await this.call("editMessageCaption", {
        chat_id: chatId,
        message_id: messageId,
        caption: applyCustomEmojis(caption), // 9.55 : identité visuelle (no-op sans ids)
        parse_mode: "HTML",
        ...(keyboard ? { reply_markup: keyboard } : {}),
      });
      return true;
    } catch (e: any) {
      const description = String(e?.message || "");
      if (description.includes("message is not modified")) return true;
      if (
        e instanceof TelegramError &&
        (e.httpStatus === 429 || /too many requests/i.test(description))
      ) {
        this.freezeEdits(description);
        return !essential; // 9.47 : essential → repli sendMessage
      }
      return false;
    }
  }

  /** Nettoyage discret des messages transitoires (jamais bloquant). */
  async deleteMessage(chatId: number, messageId: number): Promise<boolean> {
    try {
      await this.call("deleteMessage", { chat_id: chatId, message_id: messageId });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 9.56 : appel POST multipart (JSON en champs texte + fichiers) — même
   * discipline que sendDocument : file sérialisée, délai d'annulation, UN
   * seul nouvel essai sur 429 (jamais de boucle). Erreur Telegram remontée
   * en TelegramError (méthode + code HTTP) pour un diagnostic exact.
   */
  private async multipartCall(
    method: string,
    fields: Record<string, string>,
    files: { name: string; filename: string; contentType: string; data: Buffer }[],
    timeoutMs = 60_000,
  ): Promise<Record<string, unknown>> {
    const boundary = `----nvForm${Date.now().toString(16)}`;
    const body = multipartBody(boundary, fields, files);
    const post = () =>
      this.enqueue(() =>
        fetchWithTimeout(
          `${API_BASE}/bot${this.token}/${method}`,
          {
            method: "POST",
            headers: {
              "Content-Type": `multipart/form-data; boundary=${boundary}`,
              "Content-Length": String(body.length),
            },
            body: body as unknown as BodyInit,
          } as RequestInit,
          timeoutMs,
        ),
      );
    const readResult = async (res: Response): Promise<Record<string, unknown>> => {
      const data: { ok?: boolean; result?: unknown; description?: string } | null = await res
        .json()
        .catch(() => null);
      if (!res.ok || !data?.ok) {
        throw new TelegramError(
          String(data?.description ?? `HTTP ${res.status}`),
          method,
          res.status,
        );
      }
      return (data.result ?? {}) as Record<string, unknown>;
    };
    try {
      let res = await post();
      // 429 → délai annoncé respecté, UN seul nouvel essai (modèle sendDocument).
      if (res.status === 429) {
        const probe: any = await res.json().catch(() => null);
        const wait = parseRetryAfterMs(String(probe?.description || ""));
        console.warn(
          `[nv] Telegram flood (${method}) — nouvel essai dans ${Math.round(wait / 1000)} s`,
        );
        await new Promise((r) => setTimeout(r, wait));
        res = await post();
      }
      return await readResult(res);
    } catch (e: any) {
      if (e instanceof TelegramError) throw e;
      throw new TelegramError(String(e?.message || e), method, 0);
    }
  }

  /**
   * 9.56 : crée le set d'emojis custom du bot (createNewStickerSet Bot API —
   * sticker_type "custom_emoji"). Règles (docs Telegram) : nom en
   * minuscules/chiffres/underscores, commence par une lettre, PAS de
   * doubles underscores, termine par `_by_<bot_username>`, 1-64 car. ;
   * 1-50 stickers initiaux (au-delà → addStickerToSet) ; l'UTILISATEUR
   * (user_id = owner) doit avoir DÉMARRÉ le bot ; needs_repainting = false
   * (on garde les couleurs d'origine, pas de recoloration au texte).
   */
  async createNewStickerSet(
    userId: number,
    name: string,
    title: string,
    stickers: TgStickerUpload[],
    opts?: { stickerType?: string },
  ): Promise<boolean> {
    if (stickers.length < 1 || stickers.length > 50) {
      throw new Error(`createNewStickerSet : 1-50 stickers initiaux (${stickers.length} fournis)`);
    }
    const files = stickers.map((s, i) => ({
      name: `f${i}`,
      filename: s.fileName.replace(/[^\w.-]/g, "_"),
      contentType: "image/webp",
      data: s.data,
    }));
    const inputStickers = stickers.map((s, i) => ({
      sticker: `attach://f${i}`,
      emoji_list: s.emojiList,
      ...(s.keywords && s.keywords.length > 0 ? { keywords: s.keywords } : {}),
      format: "static", // requis depuis Bot API 7.2 — WebP/PNG statique
    }));
    await this.multipartCall(
      "createNewStickerSet",
      {
        user_id: String(userId),
        name,
        title,
        sticker_type: opts?.stickerType ?? "custom_emoji",
        stickers: JSON.stringify(inputStickers),
      },
      files,
    );
    return true; // createNewStickerSet rend true en cas de succès (sinon exception)
  }

  /**
   * 9.56 : ajoute UN sticker au set existant (au-delà des 50 initiaux —
   * même discipline, file sérialisée entre chaque ajout).
   */
  async addStickerToSet(userId: number, name: string, sticker: TgStickerUpload): Promise<boolean> {
    const inputSticker = {
      sticker: "attach://f0",
      emoji_list: sticker.emojiList,
      ...(sticker.keywords && sticker.keywords.length > 0 ? { keywords: sticker.keywords } : {}),
      format: "static",
    };
    await this.multipartCall(
      "addStickerToSet",
      {
        user_id: String(userId),
        name,
        sticker: JSON.stringify(inputSticker),
      },
      [
        {
          name: "f0",
          filename: sticker.fileName.replace(/[^\w.-]/g, "_"),
          contentType: "image/webp",
          data: sticker.data,
        },
      ],
    );
    return true; // addStickerToSet rend true en cas de succès (sinon exception)
  }

  /**
   * 9.56 : lit le set (getStickerSet) — pour un set custom_emoji chaque
   * sticker porte son custom_emoji_id (l'identifiant que NV_CUSTOM_EMOJIS
   * référence dans <tg-emoji emoji-id="…">).
   */
  async getStickerSet(name: string): Promise<{
    name: string;
    title: string;
    sticker_type?: string;
    stickers: Array<{ emoji: string; custom_emoji_id?: string; is_custom_emoji?: boolean }>;
  }> {
    return this.call("getStickerSet", { name });
  }

  /**
   * Envoi direct d'un fichier (limite Bot API : 50 Mo).
   *
   * 9.37 (P4 — mémoire) : AVANT, readFileSync chargeait TOUT le fichier en
   * RAM (puis une copie dans le Blob : ~2× la taille en pointe). Maintenant
   * le corps multipart est un FLUX : préambule + morceaux du fichier +
   * épilogue, Content-Length exact — mémoire constante (~64 Ko) quel que
   * soit le fichier. File d'envoi conservée ; 429 respecté (retry_after,
   * un seul nouvel essai) comme le reste de l'adaptateur.
   */
  async sendDocument(chatId: number, filePath: string, filename: string): Promise<boolean> {
    const fs = await import("fs");
    const { Readable } = await import("stream");
    let size: number;
    try {
      size = fs.statSync(filePath).size;
    } catch {
      return false;
    }
    const boundary = `----nvForm${Date.now().toString(16)}`;
    // filename ASCII sûr + forme RFC 5987 pour l'Unicode (comme contentDisposition).
    const asciiName = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\\r\n]/g, "_");
    const preamble = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="document"; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(filename)}\r\n` +
        `Content-Type: video/mp4\r\n\r\n`,
      "utf8",
    );
    const postamble = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
    const totalLength = preamble.length + size + postamble.length;
    const makeBody = (): ReadableStream => {
      async function* gen(): AsyncGenerator<Buffer> {
        yield preamble;
        for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 1 << 16 })) {
          yield chunk as Buffer;
        }
        yield postamble;
      }
      return Readable.toWeb(Readable.from(gen())) as unknown as ReadableStream;
    };
    // 9.51 (audit B2 — P1.B) : AVANT, ce fetch n'avait AUCUN délai — un
    // socket figé laissait la promesse en attente à vie et, la file d'envois
    // étant sérialisée, TOUT le bot devenait muet. Timeout large (un upload
    // de 50 Mo peut être long) ; l'annulation remonte au catch → false, la
    // file est libérée. Une éventuelle nouvelle tentative reste bornée (une
    // seule, dans deliverOutcome) : jamais de duplication non contrôlée.
    const post = () =>
      this.enqueue(() =>
        fetchWithTimeout(
          `${API_BASE}/bot${this.token}/sendDocument`,
          {
            method: "POST",
            headers: {
              "Content-Type": `multipart/form-data; boundary=${boundary}`,
              "Content-Length": String(totalLength),
            },
            body: makeBody() as unknown as BodyInit,
            duplex: "half",
          } as RequestInit,
          TelegramApi.SEND_DOCUMENT_TIMEOUT_MS,
        ),
      );
    try {
      let res = await post();
      // 9.37 : flood → délai annoncé respecté, UN seul nouvel essai.
      if (res.status === 429) {
        const probe: any = await res.json().catch(() => null);
        const wait = parseRetryAfterMs(String(probe?.description || ""));
        console.warn(
          `[nv] Telegram flood (document) — nouvel essai dans ${Math.round(wait / 1000)} s`,
        );
        await new Promise((r) => setTimeout(r, wait));
        res = await post();
      }
      const data: any = await res.json().catch(() => null);
      return Boolean(res.ok && data?.ok);
    } catch {
      return false;
    }
  }
}
