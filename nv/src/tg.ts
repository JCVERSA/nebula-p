/**
 * nv — adaptateur Telegram Bot API, NATIF (fetch Node 20, zéro dépendance) :
 * long polling getUpdates, sendMessage/editMessageText (claviers inline),
 * answerCallbackQuery, sendDocument (multipart). Aucun framework — c'est la
 * partie « légère » demandée : ~150 lignes, aucune installation.
 */

const API_BASE = "https://api.telegram.org";

export interface TgButton {
  text: string;
  callback_data?: string;
  url?: string;
  /** 9.27 (phase 6) : bouton « passer en inline » — pré-remplit @bot dans la saisie. */
  switch_inline_query?: string;
}

export interface TgMessage {
  message_id: number;
  chat: { id: number };
  text?: string;
}

export interface TgCallbackQuery {
  id: string;
  data?: string;
  message?: TgMessage;
  from?: { id: number; first_name?: string; username?: string };
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage & { from?: { id: number; first_name?: string; username?: string } };
  callback_query?: TgCallbackQuery;
  /** 9.27 (phase 6) : requête inline « @nv_bot <query> » dans un chat quelconque. */
  inline_query?: {
    id: string;
    from?: { id: number; first_name?: string; username?: string };
    query?: string;
    offset?: string;
  };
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

export class TelegramApi {
  private offset = 0;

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

  private async call<T = any>(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
    const attempt = async (): Promise<T> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`${API_BASE}/bot${this.token}/${method}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(params),
          signal: controller.signal,
        });
        const data: any = await res.json().catch(() => null);
        if (!res.ok || !data?.ok) {
          throw new TelegramError(String(data?.description || `HTTP ${res.status}`), method, res.status);
        }
        return data.result as T;
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      return await attempt();
    } catch (e: any) {
      // 9.28 : flood Telegram → on RESPECTE le délai annoncé, puis UN seul
      // nouvel essai (jamais de boucle).
      const flood = e instanceof TelegramError && (e.httpStatus === 429 || /too many requests/i.test(e.message));
      if (flood) {
        const wait = parseRetryAfterMs(e.message);
        console.warn(`[nv] Telegram flood — nouvel essai dans ${Math.round(wait / 1000)} s (${method})`);
        await new Promise((r) => setTimeout(r, wait));
        return await attempt();
      }
      throw e;
    }
  }

  async getMe(): Promise<{ id: number; username?: string; first_name?: string }> {
    return this.call("getMe", {});
  }

  /** Long polling — rend null sur timeout/réseau (l'appelant retente). */
  async pollUpdates(timeoutSec = 25): Promise<TgUpdate[]> {
    try {
      const result = await this.call<TgUpdate[]>(
        "getUpdates",
        { offset: this.offset, timeout: timeoutSec, allowed_updates: ["message", "callback_query", "inline_query"] },
        (timeoutSec + 10) * 1000,
      );
      for (const update of result) this.offset = Math.max(this.offset, update.update_id + 1);
      return result;
    } catch {
      return [];
    }
  }

  stopPolling(): void {
    // Le prochain cycle verra l'arrêt (SIGTERM du superviseur termine le process).
  }

  async sendMessage(chatId: number, text: string, keyboard?: { inline_keyboard: TgButton[][] }): Promise<TgMessage> {
    return this.enqueue(() =>
      this.call("sendMessage", {
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...(keyboard ? { reply_markup: keyboard } : {}),
      }),
    );
  }

  async editMessageText(chatId: number, messageId: number, text: string, keyboard?: { inline_keyboard: TgButton[][] }): Promise<boolean> {
    try {
      await this.call("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...(keyboard ? { reply_markup: keyboard } : {}),
      });
      return true;
    } catch (e: any) {
      const description = String(e?.message || "");
      // « message is not modified » — édition trop rapprochée : ignorer.
      if (description.includes("message is not modified")) return true;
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
  async sendMessageWithReplyMarkup(chatId: number, text: string, markup: ReplyMarkup): Promise<TgMessage> {
    return this.enqueue(() =>
      this.call("sendMessage", {
        chat_id: chatId,
        text,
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
          results,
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
      await this.call("answerCallbackQuery", { callback_query_id: callbackQueryId, ...(text ? { text } : {}) }, 10_000);
    } catch {}
  }

  /**
   * 9.25 (refonte Premium Dark) : affiche d'un animé envoyée PAR URL —
   * c'est Telegram qui télécharge l'image (aucune dépendance, aucun binaire).
   * Rend null si Telegram refuse l'URL (image absente/injoignable) : l'appelant
   * retombe sur une carte texte — jamais d'écran cassé.
   */
  async sendPhotoUrl(
    chatId: number,
    photoUrl: string,
    caption: string,
    keyboard?: { inline_keyboard: TgButton[][] },
  ): Promise<TgMessage | null> {
    try {
      return await this.enqueue(() =>
        this.call<TgMessage>("sendPhoto", {
          chat_id: chatId,
          photo: photoUrl,
          caption,
          parse_mode: "HTML",
          ...(keyboard ? { reply_markup: keyboard } : {}),
        }),
      );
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
  ): Promise<boolean> {
    try {
      await this.call("editMessageCaption", {
        chat_id: chatId,
        message_id: messageId,
        caption,
        parse_mode: "HTML",
        ...(keyboard ? { reply_markup: keyboard } : {}),
      });
      return true;
    } catch (e: any) {
      const description = String(e?.message || "");
      if (description.includes("message is not modified")) return true;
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

  /** Envoi direct d'un fichier (limite Bot API : 50 Mo). */
  async sendDocument(chatId: number, filePath: string, filename: string): Promise<boolean> {
    const fs = await import("fs");
    const buffer = fs.readFileSync(filePath);
    const form = new FormData();
    form.append("chat_id", String(chatId));
    const blob = new Blob([new Uint8Array(buffer)], { type: "video/mp4" });
    form.append("document", blob, filename);
    try {
      const res = await this.enqueue(() =>
        fetch(`${API_BASE}/bot${this.token}/sendDocument`, { method: "POST", body: form }),
      );
      const data: any = await res.json().catch(() => null);
      return Boolean(res.ok && data?.ok);
    } catch {
      return false;
    }
  }
}
