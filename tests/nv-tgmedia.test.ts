/**
 * 9.61 — affiches inline hébergées par TELEGRAM (file_id réutilisable).
 *
 * Pipeline testé SANS réseau et SANS vrai Telegram :
 *   - purs : bestPhotoSize (plus grande taille), storageConfigured,
 *     tgMediaFile (par bot — un file_id n'est PAS partageable), FIFO ;
 *   - ensureTgPhoto : upload UNE fois → file_id persisté → réutilisation
 *     (zéro nouvel upload), affiche changée (sha) → re-upload contrôlé,
 *     échec → backoff (aucun martèlement), destination absente → null net ;
 *   - persistance : survit à un « redémarrage » (module rechargé) ;
 *   - single-flight : deux appels simultanés = UN upload ;
 *   - résultats INLINE : InlineQueryResultCachedPhoto exact (photo_file_id,
 *     caption, bouton, PAS d'input_message_content, PAS d'URL publique) ;
 *     priorité cached > photo URL > article ; replis sélectionnables.
 *
 * Les uploads sont MOCKÉS (io.uploadPhoto injecté) — aucune image réelle
 * n'est envoyée à un canal de production. L'interaction Telegram réelle
 * reste une vérification de production (owner).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { createHash } from "crypto";

let tmpHome: string;
let tgmedia: typeof import("../nv/src/tgmedia.js");
let inline: typeof import("../nv/src/inline.js");
let thumbs: typeof import("../nv/src/thumbs.js");
let canvas: typeof import("@napi-rs/canvas");

const BOT = "tests";
const URL_A = "https://anime-sama.to/catalogue/cache-961/";
const URL_B = "https://anime-sama.to/catalogue/autre-961/";
const STORE_CHAT = "@nv_posters";

beforeAll(async () => {
  tmpHome = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-tgmedia-"));
  process.env.NV_HOME = tmpHome;
  tgmedia = (await import("../nv/src/tgmedia.js")) as typeof import("../nv/src/tgmedia.js");
  inline = (await import("../nv/src/inline.js")) as typeof import("../nv/src/inline.js");
  thumbs = (await import("../nv/src/thumbs.js")) as typeof import("../nv/src/thumbs.js");
  canvas = await import("@napi-rs/canvas");
  thumbs.resetThumbRegistryForTests();
  tgmedia.resetTgMediaForTests(BOT);
});

afterAll(() => {
  delete process.env.NV_HOME;
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch {}
});

/** Vraie image JPEG (400×600) — décodable, dimensions exactes. */
function makeJpeg(w: number, h: number): Buffer {
  const cv = canvas.createCanvas(w, h);
  const ctx = cv.getContext("2d");
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, "#8B5CF6");
  g.addColorStop(1, "#69E5EA");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  return cv.toBuffer("image/jpeg", 85);
}

/** Message Telegram simulé : photo[] avec plusieurs tailles. */
const tgMessage = (fileId: string, sizes: Array<{ w: number; h: number }>) => ({
  message_id: 1,
  chat: { id: -1001234 },
  photo: sizes.map((s, i) => ({ file_id: `${fileId}-${i}`, file_unique_id: `u${i}`, width: s.w, height: s.h })),
});

// ─── Purs ───────────────────────────────────────────────────────────────────

describe("nv — 9.61 : purs de tgmedia.ts", () => {
  it("bestPhotoSize : la plus GRANDE taille gagne (à égalité : la dernière) ; formats invalides → null", () => {
    const msg = tgMessage("f", [
      { w: 90, h: 90 },
      { w: 320, h: 320 },
      { w: 800, h: 1200 },
      { w: 320, h: 320 },
    ]);
    const best = tgmedia.bestPhotoSize((msg as unknown as { photo: unknown }).photo);
    expect(best?.fileId).toBe("f-2"); // 800×1200
    expect(best?.width).toBe(800);
    expect(best?.fileUniqueId).toBe("u2");
    expect(tgmedia.bestPhotoSize(null)).toBeNull();
    expect(tgmedia.bestPhotoSize([])).toBeNull();
    expect(tgmedia.bestPhotoSize([{ file_id: "" }, { nope: 1 }])).toBeNull();
  });

  it("storageConfigured : id numérique ou @canal ; vide/autre → faux", () => {
    expect(tgmedia.storageConfigured("-1001234567890")).toBe(true);
    expect(tgmedia.storageConfigured("12345")).toBe(true);
    expect(tgmedia.storageConfigured("@nv_posters")).toBe(true);
    expect(tgmedia.storageConfigured("")).toBe(false);
    expect(tgmedia.storageConfigured("nv_posters")).toBe(false);
    expect(tgmedia.storageConfigured("https://t.me/x")).toBe(false);
    expect(tgmedia.storageConfigured("@ab")).toBe(false); // trop court
  });

  it("tgMediaFile : un fichier PAR bot (un file_id n'est jamais partagé), nom sécurisé", () => {
    expect(tgmedia.tgMediaFile("botA")).toContain("tgmedia-botA.json");
    expect(tgmedia.tgMediaFile("botA")).not.toBe(tgmedia.tgMediaFile("botB"));
    expect(tgmedia.tgMediaFile("../evil/token")).not.toContain(".."); // sécurisé
  });

  it("pickTgMediaEvictions : FIFO (les plus anciennes entrées d'abord), rien sous le plafond", () => {
    const entries = [1, 2, 3, 4, 5].map((i) => ({ animeUrl: `u${i}`, id: `i${i}`, fileId: `f${i}`, sha256: `s${i}`, width: 1, height: 1, createdAt: i, version: 2 }));
    expect(tgmedia.pickTgMediaEvictions(entries, 5)).toEqual([]);
    expect(tgmedia.pickTgMediaEvictions(entries, 3).map((e) => e.animeUrl)).toEqual(["u1", "u2"]);
  });
});

// ─── ensureTgPhoto (uploads mockés) ─────────────────────────────────────────

describe("nv — 9.61 : ensureTgPhoto (upload une fois, réutilisation, résilience)", () => {
  it("nouvelle affiche : upload UNE fois → file_id persisté ; 2e appel : AUCUN nouvel upload", async () => {
    tgmedia.resetTgMediaForTests(BOT);
    const jpeg = makeJpeg(400, 600);
    let uploads = 0;
    const io = {
      getMedia: async () => ({ full: jpeg, thumb: jpeg, width: 400, height: 600 }),
      uploadPhoto: async () => {
        uploads++;
        return tgMessage("fileA", [
          { w: 90, h: 90 },
          { w: 400, h: 600 },
        ]);
      },
    };
    const e1 = await tgmedia.ensureTgPhoto(BOT, URL_A, STORE_CHAT, io);
    expect(e1).not.toBeNull();
    expect(uploads).toBe(1);
    expect(e1!.fileId).toBe("fileA-1"); // la plus grande taille
    expect(e1!.sha256).toBe(createHash("sha256").update(jpeg).digest("hex"));
    expect(e1!.width).toBe(400);
    expect(e1!.version).toBe(tgmedia.TG_MEDIA_VERSION);
    // Réutilisation : lecture cache → zéro upload, zéro re-download.
    const e2 = await tgmedia.ensureTgPhoto(BOT, URL_A, STORE_CHAT, io);
    expect(uploads).toBe(1);
    expect(e2!.fileId).toBe(e1!.fileId);
    // cachedTgPhoto : lecture sans réseau pour les résultats inline.
    expect(tgmedia.cachedTgPhoto(BOT, URL_A)).toEqual({ fileId: "fileA-1", width: 400, height: 600 });
  });

  it("PERSISTANCE : le mapping survit à un redémarrage (mémoire purgée, FICHIER relu, zéro nouvel upload)", async () => {
    tgmedia.resetTgMediaForTests(BOT);
    const jpeg = makeJpeg(400, 600);
    let uploads = 0;
    const io = {
      getMedia: async () => ({ full: jpeg, thumb: jpeg, width: 400, height: 600 }),
      uploadPhoto: async () => {
        uploads++;
        return tgMessage("fileB", [{ w: 400, h: 600 }]);
      },
    };
    await tgmedia.ensureTgPhoto(BOT, URL_B, STORE_CHAT, io);
    expect(uploads).toBe(1);
    const raw = JSON.parse(fs.readFileSync(tgmedia.tgMediaFile(BOT), "utf8"));
    expect(raw.entries).toHaveLength(1);
    expect(raw.entries[0].fileId).toBe("fileB-0");
    expect(raw.entries[0].animeUrl).toBe(URL_B);
    // « REDÉMARRAGE » : mémoire purgée, disque conservé → relecture SANS upload.
    tgmedia.reloadTgMediaForTests(BOT);
    expect(tgmedia.cachedTgPhoto(BOT, URL_B)).toEqual({ fileId: "fileB-0", width: 400, height: 600 });
    const e2 = await tgmedia.ensureTgPhoto(BOT, URL_B, STORE_CHAT, io);
    expect(uploads).toBe(1); // toujours UN seul upload
    expect(e2!.fileId).toBe("fileB-0");
  });

  it("affiche CHANGÉE (sha différent) → récupération contrôlée : re-upload UNE fois, mapping mis à jour", async () => {
    tgmedia.resetTgMediaForTests(BOT);
    let jpeg = makeJpeg(400, 600);
    let fileIdSeq = 0;
    const io = {
      getMedia: async () => ({ full: jpeg, thumb: jpeg, width: 400, height: 600 }),
      uploadPhoto: async () => {
        fileIdSeq++;
        return tgMessage(`fileC${fileIdSeq}`, [{ w: 400, h: 600 }]);
      },
    };
    await tgmedia.ensureTgPhoto(BOT, URL_A, STORE_CHAT, io);
    expect(fileIdSeq).toBe(1);
    // L'affiche source change (autre image) → sha différent.
    jpeg = makeJpeg(410, 610);
    const e2 = await tgmedia.ensureTgPhoto(BOT, URL_A, STORE_CHAT, io);
    expect(fileIdSeq).toBe(2); // UN re-upload, pas une boucle
    expect(e2!.fileId).toBe("fileC2-0");
    // Stabilisé : l'image ne change plus → plus aucun upload.
    await tgmedia.ensureTgPhoto(BOT, URL_A, STORE_CHAT, io);
    expect(fileIdSeq).toBe(2);
  });

  it("file_id INVALIDE signalé → invalidateTgPhoto retire le mapping (les caches image restent intacts)", async () => {
    tgmedia.resetTgMediaForTests(BOT);
    const jpeg = makeJpeg(400, 600);
    const io = {
      getMedia: async () => ({ full: jpeg, thumb: jpeg, width: 400, height: 600 }),
      uploadPhoto: async () => tgMessage("fileD", [{ w: 400, h: 600 }]),
    };
    await tgmedia.ensureTgPhoto(BOT, URL_A, STORE_CHAT, io);
    expect(tgmedia.cachedTgPhoto(BOT, URL_A)).not.toBeNull();
    tgmedia.invalidateTgPhoto(BOT, URL_A);
    expect(tgmedia.cachedTgPhoto(BOT, URL_A)).toBeNull();
    // Le fichier mapping ne contient plus l'entrée.
    const raw = JSON.parse(fs.readFileSync(tgmedia.tgMediaFile(BOT), "utf8"));
    expect(raw.entries).toHaveLength(0);
  });

  it("échec d'UPLOAD (permissions/réseau) → null + BACKOFF : aucun nouvel essai immédiat", async () => {
    tgmedia.resetTgMediaForTests(BOT);
    const jpeg = makeJpeg(400, 600);
    let attempts = 0;
    const io = {
      getMedia: async () => ({ full: jpeg, thumb: jpeg, width: 400, height: 600 }),
      uploadPhoto: async () => {
        attempts++;
        throw new Error("Bad Request: chat not found");
      },
    };
    expect(await tgmedia.ensureTgPhoto(BOT, URL_A, STORE_CHAT, io)).toBeNull();
    expect(attempts).toBe(1);
    // Recherches suivantes (froides) : backoff → aucun martèlement.
    expect(await tgmedia.ensureTgPhoto(BOT, URL_A, STORE_CHAT, io)).toBeNull();
    expect(await tgmedia.ensureTgPhoto(BOT, URL_A, STORE_CHAT, io)).toBeNull();
    expect(attempts).toBe(1);
    expect(tgmedia.cachedTgPhoto(BOT, URL_A)).toBeNull();
  });

  it("réponse Telegram SANS photo[] (invalide) → null, pas de faux file_id", async () => {
    tgmedia.resetTgMediaForTests(BOT);
    const jpeg = makeJpeg(400, 600);
    const io = {
      getMedia: async () => ({ full: jpeg, thumb: jpeg, width: 400, height: 600 }),
      uploadPhoto: async () => ({ message_id: 1 }), // pas de photo
    };
    expect(await tgmedia.ensureTgPhoto(BOT, URL_A, STORE_CHAT, io)).toBeNull();
  });

  it("destination ABSENTE (NV_MEDIA_STORAGE_CHAT_ID vide/invalide) → null net, aucun upload, aucun faux succès", async () => {
    tgmedia.resetTgMediaForTests(BOT);
    let uploads = 0;
    const io = {
      getMedia: async () => ({ full: makeJpeg(400, 600), thumb: Buffer.alloc(0), width: 400, height: 600 }),
      uploadPhoto: async () => {
        uploads++;
        return tgMessage("x", [{ w: 1, h: 1 }]);
      },
    };
    expect(await tgmedia.ensureTgPhoto(BOT, URL_A, "", io)).toBeNull();
    expect(await tgmedia.ensureTgPhoto(BOT, URL_A, "pas-un-id", io)).toBeNull();
    expect(uploads).toBe(0);
  });

  it("affiche INDISPONIBLE (média null) → null, aucun upload", async () => {
    tgmedia.resetTgMediaForTests(BOT);
    let uploads = 0;
    const io = {
      getMedia: async () => null,
      uploadPhoto: async () => {
        uploads++;
        return tgMessage("y", [{ w: 1, h: 1 }]);
      },
    };
    expect(await tgmedia.ensureTgPhoto(BOT, URL_A, STORE_CHAT, io)).toBeNull();
    expect(uploads).toBe(0);
  });

  it("SINGLE-FLIGHT : deux appels simultanés pour la même affiche = UN upload", async () => {
    tgmedia.resetTgMediaForTests(BOT);
    const jpeg = makeJpeg(400, 600);
    let uploads = 0;
    const io = {
      getMedia: async () => {
        await new Promise((r) => setTimeout(r, 25));
        return { full: jpeg, thumb: jpeg, width: 400, height: 600 };
      },
      uploadPhoto: async () => {
        uploads++;
        await new Promise((r) => setTimeout(r, 25));
        return tgMessage("fileSF", [{ w: 400, h: 600 }]);
      },
    };
    const [a, b] = await Promise.all([
      tgmedia.ensureTgPhoto(BOT, URL_A, STORE_CHAT, io),
      tgmedia.ensureTgPhoto(BOT, URL_A, STORE_CHAT, io),
    ]);
    expect(uploads).toBe(1);
    expect(a!.fileId).toBe(b!.fileId);
  });

  it("hash DIFFÉRENT pour deux images différentes (pas de collision)", async () => {
    tgmedia.resetTgMediaForTests(BOT);
    const j1 = makeJpeg(400, 600);
    const j2 = makeJpeg(400, 601);
    const io1 = { getMedia: async () => ({ full: j1, thumb: j1, width: 400, height: 600 }), uploadPhoto: async () => tgMessage("h1", [{ w: 400, h: 600 }]) };
    const io2 = { getMedia: async () => ({ full: j2, thumb: j2, width: 400, height: 601 }), uploadPhoto: async () => tgMessage("h2", [{ w: 400, h: 601 }]) };
    const a = await tgmedia.ensureTgPhoto(BOT, `${URL_A}a`, STORE_CHAT, io1);
    const b = await tgmedia.ensureTgPhoto(BOT, `${URL_A}b`, STORE_CHAT, io2);
    expect(a!.sha256).not.toBe(b!.sha256);
    expect(a!.fileId).not.toBe(b!.fileId);
  });
});

// ─── Résultats INLINE (InlineQueryResultCachedPhoto) ────────────────────────

describe("nv — 9.61 : résultats INLINE en photo cachée (file_id)", () => {
  const items = [
    { title: "Dream<land> & Co", url: "https://anime-sama.to/catalogue/dreamland/", subtitle: "VF & VOSTFR", posterUrl: "https://img/poster.jpg" },
    { title: "Autre", url: "https://anime-sama.to/catalogue/autre-anime/" },
  ];
  const cached = (r: ReturnType<typeof inline.buildInlineResults>[number]) => {
    if (r.type !== "photo" || !("photo_file_id" in r)) throw new Error("attendu une photo CACHÉE");
    return r;
  };

  it("cachedPhotoFor → InlineQueryResultCachedPhoto EXACT : photo_file_id, caption, bouton — NI URL, NI input_message_content", () => {
    const out = inline.buildInlineResults(items, "nv_bot", {
      cachedPhotoFor: (it) => (it.title.includes("Dream") ? { fileId: "FILEID123", width: 800, height: 1200 } : null),
      photoUrlFor: () => "https://pub.example/p/never", // ne doit PAS primer
    });
    const r = cached(out[0]);
    expect(r.type).toBe("photo");
    expect(r.photo_file_id).toBe("FILEID123");
    expect(r.id).toBe(inline.inlineId("https://anime-sama.to/catalogue/dreamland/"));
    expect(r.title).toBe("Dream<land> & Co");
    expect(r.caption).toContain("<b>Dream&lt;land&gt; &amp; Co</b>");
    expect(r.caption).toContain("Ouvre le bot en privé");
    expect(r.parse_mode).toBe("HTML");
    const btn = r.reply_markup?.inline_keyboard[0][0];
    expect(btn?.text).toBe("▶️ Ouvrir dans nv");
    expect(btn?.url).toBe("https://t.me/nv_bot?start=dreamland");
    // JAMAIS d'URL publique en substitut, JAMAIS d'input_message_content.
    expect(JSON.stringify(r)).not.toContain("photo_url");
    expect("input_message_content" in r).toBe(false);
    expect(JSON.stringify(out[0])).not.toContain("input_message_content");
    // L'item SANS file_id retombe sur la photo par URL (9.60) : sélectionnable.
    expect(out[1].type).toBe("photo");
    expect("photo_url" in out[1]).toBe(true);
  });

  it("ids uniques et stables ; uniques même entre cached et photo-URL", () => {
    const out = inline.buildInlineResults(items, "nv_bot", {
      cachedPhotoFor: () => ({ fileId: "F" }),
      photoUrlFor: () => "https://pub.example/p/x",
    });
    expect(new Set(out.map((r) => r.id)).size).toBe(out.length);
    expect(out.map((r) => r.id)).toEqual([inline.inlineId(items[0].url), inline.inlineId(items[1].url)]);
  });

  it("sans cached NI photoUrl → ARTICLES sélectionnables (comportement conservé)", () => {
    const out = inline.buildInlineResults(items, "nv_bot");
    expect(out.every((r) => r.type === "article")).toBe(true);
  });

  it("caption : limite 1024 respectée (texte visible)", () => {
    const cap = inline.inlineCaption("Titre", "sous-titre ".repeat(300));
    expect(cap.replace(/<[^>]+>/g, "").length).toBeLessThanOrEqual(1024);
  });
});

// ─── Câblage (sources) ──────────────────────────────────────────────────────

describe("nv — 9.61 : câblage des sources", () => {
  const read = (f: string) => fs.readFileSync(path.join(process.cwd(), "nv", "src", f), "utf8");

  it("bot.ts : cachedPhotoFor prioritaire, upload vers la destination de stockage, préchauffage borné", () => {
    const src = read("bot.ts");
    expect(src).toContain("cachedTgPhoto(tgMediaBotKey, it.url)");
    expect(src).toContain("ensureTgPhotoForAnime(tgMediaBotKey, it.url");
    expect(src).toContain("api.sendPhotoFile(env.mediaStorageChatId, jpeg");
    expect(src).toContain("storageConfigured(env.mediaStorageChatId)");
    // La destination n'est JAMAIS la conversation d'un utilisateur :
    expect(src).toContain("DESTINATION DE STOCKAGE"); // commentaire de contrat
  });

  it("tg.ts : sendPhotoFile (multipart) — upload de FICHIER local, caption HTML optionnelle", () => {
    const src = read("tg.ts");
    expect(src).toContain("async sendPhotoFile(");
    expect(src).toContain('name: "photo"');
    expect(src).toContain('filename: "poster.jpg"');
  });

  it("env.ts + env.html + nv.sh : NV_MEDIA_STORAGE_CHAT_ID partout (éditeur, CLI, validation)", () => {
    expect(read("env.ts")).toContain('"NV_MEDIA_STORAGE_CHAT_ID"');
    expect(read("env.ts")).toContain("mediaStorageChatId:");
    const page = fs.readFileSync(path.join(process.cwd(), "nv", "dashboard", "env.html"), "utf8");
    expect(page).toContain("NV_MEDIA_STORAGE_CHAT_ID");
    const sh = fs.readFileSync(path.join(process.cwd(), "nv", "nv.sh"), "utf8");
    expect(sh).toContain("NV_MEDIA_STORAGE_CHAT_ID");
  });

  it("routes 9.60 /p//t/ : CONSERVÉES (repli photos par URL + vignettes) — proxy superviseur intact", () => {
    const botserver = read("botserver.ts");
    expect(botserver).toContain("/p/:id");
    expect(botserver).toContain("/t/:id");
    const sup = read("supervisor.ts");
    expect(sup).toContain("|b|t|p)");
  });
});
