import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";

/**
 * 9.55 — emojis custom Telegram (identité visuelle, owner) :
 *
 *   - registre sémantique PUR (parse, transform, repli, deep) ;
 *   - configuration à chaud (mtime de nv/.env, variable process prioritaire) ;
 *   - câblage TelegramApi : markup dans les 6 chemins HTML, rejet 400
 *     « can't parse entities » → UN renvoi Unicode (jamais de boucle, jamais
 *     de texte perdu) ;
 *   - discipline : aucun id inventé dans le code, aucun écran modifié, les
 *     libellés de boutons gardent l'Unicode.
 */

let tmpHome: string;
let emoji: typeof import("../nv/src/emoji.js");
let tg: typeof import("../nv/src/tg.js");
const repoRootDir = process.cwd();

beforeAll(async () => {
  tmpHome = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-emoji-"));
  process.env.NV_HOME = tmpHome;
  delete process.env.NV_CUSTOM_EMOJIS;
  emoji = (await import("../nv/src/emoji.js")) as typeof import("../nv/src/emoji.js");
  tg = (await import("../nv/src/tg.js")) as typeof import("../nv/src/tg.js");
});

afterAll(() => {
  delete process.env.NV_CUSTOM_EMOJIS;
  delete process.env.NV_HOME;
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch {}
});

/** Isolement du cache module (les its partagent l'instance chargée). */
function fresh(raw?: string): void {
  delete process.env.NV_CUSTOM_EMOJIS;
  if (raw !== undefined) process.env.NV_CUSTOM_EMOJIS = raw;
  emoji.resetCustomEmojiCacheForTests();
}

// ─── Registre : fonctions pures ──────────────────────────────────────────────

describe("nv — 9.55 : parse de la configuration (pur)", () => {
  it("paires valides, séparateurs , ; et saut de ligne, espaces tolérés", () => {
    const { ids } = emoji.parseCustomEmojiConfig("search=111 , trending=222;trending2=333\nfavorite=444");
    expect(ids).toEqual({ search: "111", trending: "222", favorite: "444" });
  });

  it("clé inconnue / id non numérique / entrée sans = → ignorées et rapportées", () => {
    const { ids, ignored } = emoji.parseCustomEmojiConfig("logo=1, search=abc, warning=222, xyz, =9");
    // « logo » n'est PAS une clé du registre (◆ n'est pas un emoji) → ignorée.
    expect(ids).toEqual({ warning: "222" });
    expect(ignored).toContain("logo=1");
    expect(ignored).toContain("search=abc");
    expect(ignored).toContain("xyz");
  });

  it("doublon : la DERNIÈRE valeur gagne ; valeur vide/absente → aucune association", () => {
    expect(emoji.parseCustomEmojiConfig("search=1, search=2").ids).toEqual({ search: "2" });
    expect(emoji.parseCustomEmojiConfig("").ids).toEqual({});
    expect(emoji.parseCustomEmojiConfig(undefined).ids).toEqual({});
    expect(emoji.parseCustomEmojiConfig("   ").ids).toEqual({});
  });
});

describe("nv — 9.55 : transform du HTML final (applyCustomEmojis)", () => {
  it("SANS configuration : identité OCTET POUR OCTET (le bot est inchangé)", () => {
    fresh();
    const ecran =
      "◆ <b>nv</b>\n🔎 <b>Recherche</b> — 12 résultats\n⚠️ Qualité 480P\n✅ Prêt\n⭐ Favori\n⚙️ Paramètres";
    expect(emoji.applyCustomEmojis(ecran)).toBe(ecran);
    expect(emoji.customEmojiCount()).toBe(0);
  });

  it("AVEC configuration : seuls les glyphes configurés sont enveloppés, le HTML est intact", () => {
    fresh("search=111111,warning=222222");
    expect(emoji.applyCustomEmojis("🔎 <b>Recherche</b> ⚠️ Alert ✅ ok")).toBe(
      '<tg-emoji emoji-id="111111">🔎</tg-emoji> <b>Recherche</b> <tg-emoji emoji-id="222222">⚠️</tg-emoji> Alert ✅ ok',
    );
    // Toutes les occurrences, pas seulement la première.
    expect(emoji.applyCustomEmojis("🔎 a 🔎 b")).toBe(
      '<tg-emoji emoji-id="111111">🔎</tg-emoji> a <tg-emoji emoji-id="111111">🔎</tg-emoji> b',
    );
    // Aucun décalage d'offset à calculer : la balise produit l'entité.
    expect(emoji.customEmojiCount()).toBe(2);
  });

  it("présentation texte : FE0F ajouté DANS la balise, glyphe source inchangé (✖ 🎞 ☑)", () => {
    fresh("remove=333333,film=444444,checkbox=555555");
    expect(emoji.applyCustomEmojis("✖ Retirer 🎞 Films ☑ Coché")).toBe(
      '<tg-emoji emoji-id="333333">✖️</tg-emoji> Retirer <tg-emoji emoji-id="444444">🎞️</tg-emoji> Films <tg-emoji emoji-id="555555">☑️</tg-emoji> Coché',
    );
  });

  it("emojiMarkup : markup si configuré, glyphe seul sinon (API des futurs écrans)", () => {
    fresh("search=111111");
    expect(emoji.emojiMarkup("search")).toBe('<tg-emoji emoji-id="111111">🔎</tg-emoji>');
    expect(emoji.emojiMarkup("favorite")).toBe("⭐");
  });
});

describe("nv — 9.55 : repli de secours (strip)", () => {
  it("stripCustomEmoji retire le markup, chaîne sans markup intacte", () => {
    fresh();
    expect(emoji.stripCustomEmoji('<tg-emoji emoji-id="111">🔎</tg-emoji> ok')).toBe("🔎 ok");
    expect(emoji.stripCustomEmoji("🔎 plain")).toBe("🔎 plain");
    // Markup générique (même forgé par un utilisateur) : retiré pareil.
    expect(emoji.stripCustomEmoji("x <tg-emoji emoji-id=\"9\">y</tg-emoji> z")).toBe("x y z");
  });

  it("customEmojiMarkupIn / stripCustomEmojiDeep : params imbriqués, boutons intacts, pas de mutation", () => {
    fresh();
    const params = {
      chat_id: 1,
      text: '<tg-emoji emoji-id="1">🔎</tg-emoji> q',
      reply_markup: { inline_keyboard: [[{ text: "🔎 Rechercher", callback_data: "x" }]] },
      results: [{ input_message_content: { message_text: '<tg-emoji emoji-id="2">🔥</tg-emoji> t' } }],
    };
    expect(emoji.customEmojiMarkupIn(params)).toBe(true);
    expect(emoji.customEmojiMarkupIn({ text: "🔎 simple" })).toBe(false);
    const cleaned = emoji.stripCustomEmojiDeep(params);
    expect(cleaned.text).toBe("🔎 q");
    expect(cleaned.results[0].input_message_content.message_text).toBe("🔥 t");
    // Le libellé de bouton ne contient jamais ce markup → inchangé.
    expect(cleaned.reply_markup.inline_keyboard[0][0].text).toBe("🔎 Rechercher");
    // L'ENTRÉE n'est jamais modifiée (copie profonde).
    expect(params.text).toBe('<tg-emoji emoji-id="1">🔎</tg-emoji> q');
  });
});

// ─── Configuration à chaud ───────────────────────────────────────────────────

describe("nv — 9.55 : configuration à chaud (relecture mtime, comme 9.53/9.54b)", () => {
  const envFile = () => path.join(tmpHome, ".env");

  it("nv/.env : ajout → effet ; modification → nouvelle valeur ; retrait → retour Unicode", () => {
    fresh();
    // Fichier absent : aucune association (sûr).
    expect(emoji.applyCustomEmojis("🔎 x")).toBe("🔎 x");
    // Ajout (mtime forcé distinct — deux écritures peuvent tomber dans la même ms).
    fs.writeFileSync(envFile(), "NV_CUSTOM_EMOJIS=search=111\n");
    fs.utimesSync(envFile(), new Date(1000), new Date(1000));
    expect(emoji.applyCustomEmojis("🔎 x")).toBe('<tg-emoji emoji-id="111">🔎</tg-emoji> x');
    // Modification : la nouvelle valeur gagne SANS redémarrage.
    fs.writeFileSync(envFile(), "NV_CUSTOM_EMOJIS=search=222,trending=333\n");
    fs.utimesSync(envFile(), new Date(2000), new Date(2000));
    expect(emoji.applyCustomEmojis("🔎 🔥 x")).toBe(
      '<tg-emoji emoji-id="222">🔎</tg-emoji> <tg-emoji emoji-id="333">🔥</tg-emoji> x',
    );
    // Clé retirée (mais .env édité) : retour à l'Unicode, pas d'erreur.
    fs.writeFileSync(envFile(), "NV_OWNER_ID=42\n");
    fs.utimesSync(envFile(), new Date(3000), new Date(3000));
    expect(emoji.applyCustomEmojis("🔎 🔥 x")).toBe("🔎 🔥 x");
    // Fichier supprimé : toujours aucun crash, configuration vide.
    fs.rmSync(envFile());
    expect(emoji.applyCustomEmojis("🔎 x")).toBe("🔎 x");
  });

  it("la variable d'environnement du process PRIME sur le disque si elle est définie", () => {
    fs.writeFileSync(envFile(), "NV_CUSTOM_EMOJIS=search=111\n");
    fs.utimesSync(envFile(), new Date(4000), new Date(4000));
    fresh("trending=999");
    expect(emoji.applyCustomEmojis("🔎 🔥")).toBe("🔎 <tg-emoji emoji-id=\"999\">🔥</tg-emoji>");
    fs.rmSync(envFile());
    fresh(); // retour au disque (absent) → rien
    expect(emoji.applyCustomEmojis("🔎 🔥")).toBe("🔎 🔥");
  });
});

// ─── Câblage TelegramApi (repli 400 « can't parse entities ») ────────────────

describe("nv — 9.55 : TelegramApi — markup envoyé, rejet → UN renvoi Unicode", () => {
  it("sendMessage : rejet 400 → 2e envoi SANS markup, texte original conservé, 2 appels", async () => {
    fresh("search=5367326172928956354");
    const bodies: { text?: string; parse_mode?: string }[] = [];
    let n = 0;
    const fetchMock = vi.fn(async (_u: string, init?: RequestInit) => {
      n++;
      bodies.push(JSON.parse(String(init?.body)));
      if (n === 1) {
        return {
          ok: false,
          status: 400,
          json: async () => ({ ok: false, description: "Bad Request: can't parse entities: custom emoji is not allowed for this bot" }),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 5, chat: { id: 1 } } }),
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const api = new tg.TelegramApi("123:TEST");
      const msg = await api.sendMessage(1, "🔎 <b>Recherche</b>");
      expect(msg.message_id).toBe(5);
      // Le markup est bien parti dans le premier envoi (identité visuelle).
      expect(bodies[0].text).toBe('<tg-emoji emoji-id="5367326172928956354">🔎</tg-emoji> <b>Recherche</b>');
      // Puis UN renvoi en Unicode : texte RÉCUPÉRÉ intégralement, parse_mode conservé.
      expect(bodies[1].text).toBe("🔎 <b>Recherche</b>");
      expect(bodies[1].parse_mode).toBe("HTML");
      expect(n).toBe(2); // jamais de boucle
    } finally {
      vi.unstubAllGlobals();
      fresh();
    }
  });

  it("400 SANS markup (rejet HTML d'ailleurs) : l'erreur remonte, 1 seul appel", async () => {
    fresh();
    let n = 0;
    const fetchMock = vi.fn(async () => {
      n++;
      return {
        ok: false,
        status: 400,
        json: async () => ({ ok: false, description: "Bad Request: can't parse entities: unclosed tag" }),
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const api = new tg.TelegramApi("123:TEST");
      await expect(api.sendMessage(1, "🔎 texte")).rejects.toThrow();
      expect(n).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      fresh();
    }
  });

  it("editMessageCaption : même contrat (légende photo, écran vivant)", async () => {
    fresh("anime=777");
    const bodies: { caption?: string }[] = [];
    let n = 0;
    const fetchMock = vi.fn(async (_u: string, init?: RequestInit) => {
      n++;
      bodies.push(JSON.parse(String(init?.body)));
      if (n === 1) {
        return {
          ok: false,
          status: 400,
          json: async () => ({ ok: false, description: "Bad Request: can't parse entities: emoji not found" }),
        } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const api = new tg.TelegramApi("123:TEST");
      await expect(api.editMessageCaption(1, 9, "🎬 <b>Fiche</b>")).resolves.toBe(true);
      expect(bodies[0].caption).toBe('<tg-emoji emoji-id="777">🎬</tg-emoji> <b>Fiche</b>');
      expect(bodies[1].caption).toBe("🎬 <b>Fiche</b>");
      expect(n).toBe(2);
    } finally {
      vi.unstubAllGlobals();
      fresh();
    }
  });

  it("9.60 — answerInlineQuery : CAPTION des résultats PHOTO transformée, puis repliée au renvoi", async () => {
    fresh("search=111111");
    const results = () => [
      {
        type: "photo",
        id: "a",
        photo_url: "https://pub.example/p/a",
        thumbnail_url: "https://pub.example/t/a",
        // 🔎 = fallback du registre (clé « search ») : la caption DOIT être
        // enveloppée comme le serait un message_text d'article.
        caption: "🔎 nv · <b>Titre</b>",
        parse_mode: "HTML",
      },
    ];
    const bodies: { results?: { caption?: string }[] }[] = [];
    let n = 0;
    const fetchMock = vi.fn(async (_u: string, init?: RequestInit) => {
      n++;
      bodies.push(JSON.parse(String(init?.body)));
      if (n === 1) {
        return {
          ok: false,
          status: 400,
          json: async () => ({ ok: false, description: "Bad Request: can't parse entities: no" }),
        } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const api = new tg.TelegramApi("123:TEST");
      await expect(api.answerInlineQuery("q1", results() as unknown as Record<string, unknown>[])).resolves.toBe(true);
      expect(bodies[0].results?.[0].caption).toBe('<tg-emoji emoji-id="111111">🔎</tg-emoji> nv · <b>Titre</b>');
      expect(bodies[1].results?.[0].caption).toBe("🔎 nv · <b>Titre</b>"); // repli Unicode au renvoi
      expect(n).toBe(2);
    } finally {
      vi.unstubAllGlobals();
      fresh();
    }
  });

  it("answerInlineQuery : message_text des résultats transformé, puis replié au renvoi", async () => {
    fresh("search=111111");
    const results = () => [
      {
        type: "article",
        id: "a",
        title: "T",
        input_message_content: { message_text: "🔎 Inline <b>x</b>", parse_mode: "HTML" },
      },
    ];
    const bodies: { results?: { input_message_content: { message_text: string } }[] }[] = [];
    let n = 0;
    const fetchMock = vi.fn(async (_u: string, init?: RequestInit) => {
      n++;
      bodies.push(JSON.parse(String(init?.body)));
      if (n === 1) {
        return {
          ok: false,
          status: 400,
          json: async () => ({ ok: false, description: "Bad Request: can't parse entities: no" }),
        } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const api = new tg.TelegramApi("123:TEST");
      await expect(api.answerInlineQuery("q1", results())).resolves.toBe(true);
      expect(bodies[0].results?.[0].input_message_content.message_text).toBe(
        '<tg-emoji emoji-id="111111">🔎</tg-emoji> Inline <b>x</b>',
      );
      expect(bodies[1].results?.[0].input_message_content.message_text).toBe("🔎 Inline <b>x</b>");
      expect(n).toBe(2);
    } finally {
      vi.unstubAllGlobals();
      fresh();
    }
  });

  it("le clavier de réponse garde ses libellés Unicode (boutons hors emojis custom)", () => {
    expect(tg.NV_MENU_BUTTONS[0][0].text).toBe("🔎 Rechercher");
    expect(tg.NV_MENU_BUTTONS[2][1].text).toBe("📥 Téléchargements");
    expect(tg.NV_MENU_BUTTONS[3][0].text).toBe("⚙️ Paramètres");
  });
});

// ─── Discipline de câblage (sources) ─────────────────────────────────────────

describe("nv — 9.55 : câblage des sources (aucun écran modifié, aucun id inventé)", () => {
  const read = (f: string) => fs.readFileSync(path.join(repoRootDir, "nv", "src", f), "utf-8");
  const screenSources = ["bot.ts", "inline.ts", "ui.ts", "botserver.ts", "batchpages.ts"];

  it("tg.ts : les 6 chemins HTML passent par applyCustomEmojis + branche de repli 400", () => {
    const tgSrc = read("tg.ts");
    // sendMessage, editMessageText, sendMessageWithReplyMarkup, answerInlineQuery,
    // sendPhotoUrl (fileId + URL), editMessageCaption.
    expect(tgSrc.split("applyCustomEmojis(").length - 1).toBeGreaterThanOrEqual(7);
    expect(tgSrc).toContain("customEmojiMarkupIn(params)");
    expect(tgSrc).toContain("stripCustomEmojiDeep(params)");
    // Le contrat de secours est commenté et unique (jamais de boucle).
    expect(tgSrc).toContain("UN SEUL renvoi de secours");
  });

  it("aucun écran ne contient de markup tg-emoji (déport total dans tg.ts/emoji.ts)", () => {
    for (const f of screenSources) {
      expect(read(f).includes("tg-emoji")).toBe(false);
    }
  });

  it("registre : chaque fallback existe RÉELLEMENT dans les écrans (zéro glyphe inventé)", () => {
    const all = [...screenSources, "tg.ts"].map(read).join("\n");
    for (const [, spec] of Object.entries(emoji.CUSTOM_EMOJI_REGISTRY)) {
      expect(all.includes(spec.fallback)).toBe(true); // sinon le registre a dérivé
    }
    // JAMAIS d'id brut dans le code : les ids ne viennent que de la config.
    const emojiSrc = read("emoji.ts");
    expect(emojiSrc).not.toMatch(/emoji-id="\d{3,}"/);
  });

  it("NV_CUSTOM_EMOJIS : clé ENV (dashboard/écriture) + champ de l'éditeur dashboard", () => {
    expect(read("env.ts")).toContain('"NV_CUSTOM_EMOJIS"');
    const dash = fs.readFileSync(path.join(repoRootDir, "nv", "dashboard", "index.html"), "utf-8");
    expect(dash).toContain("NV_CUSTOM_EMOJIS");
    expect(dash).toContain("Emojis custom (identité visuelle)");
  });
});
