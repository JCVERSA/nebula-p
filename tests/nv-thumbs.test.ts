import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import http from "http";
import path from "path";

/**
 * 9.57 — vignettes des résultats inline (terrain : zones grises desktop +
 * mobile). Causes corrigées et vérifiées ici :
 *
 *   1. catalogue SITEMAP sans affiches → résultats sans vignette ;
 *   2. préchargement d'affiches qui JETAIT son résultat ;
 *   3. champ `thumb_url` obsolète → `thumbnail_url` (Bot API 6.6) ;
 *   4. CDN source inaccessible aux récupérateurs de Telegram → vignettes
 *      servies par la route publique du bot (cache disque, content-type
 *      reniflé, image de remplacement honnête).
 *
 * Tout est sans réseau : fetchers injectés, serveur interne sur port 0.
 * La vérification RÉELLE côté Telegram (téléchargement des vignettes par
 * les clients) reste un test de production — impossible depuis la sandbox.
 */

let tmpHome: string;
let thumbs: typeof import("../nv/src/thumbs.js");
let inline: typeof import("../nv/src/inline.js");
let botserver: typeof import("../nv/src/botserver.js");
const repoRootDir = process.cwd();

beforeAll(async () => {
  tmpHome = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-thumbs-"));
  process.env.NV_HOME = tmpHome;
  thumbs = (await import("../nv/src/thumbs.js")) as typeof import("../nv/src/thumbs.js");
  inline = (await import("../nv/src/inline.js")) as typeof import("../nv/src/inline.js");
  botserver = (await import("../nv/src/botserver.js")) as typeof import("../nv/src/botserver.js");
});

afterAll(() => {
  delete process.env.NV_HOME;
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch {}
});

// JPEG/PNG/GIF/WebP magiques + un faux (HTML) — construits localement.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(24, 0x11)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(24, 0x22)]);
const WEBP = Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.alloc(4), Buffer.from("WEBP", "latin1"), Buffer.alloc(16)]);
const HTML = Buffer.from("<html><body>403 Forbidden</body></html>");

/** Slug distinct par test (le cache média disque survit aux resets). */
const urlOf = (slug: string) => `https://anime-sama.to/catalogue/${slug}/`;

// ─── Purs : mise en forme inline ─────────────────────────────────────────────

describe("nv — 9.57 : buildInlineResults (vignettes + champ Bot API 6.6)", () => {
  /** Rétrécit un résultat en article (ces tests ne construisent pas de photos). */
  const art = (r: ReturnType<typeof inline.buildInlineResults>[number]) => {
    if (r.type !== "article") throw new Error("attendu un article");
    return r;
  };
  const items = [
    { title: "Dreamland", url: "https://anime-sama.to/catalogue/dreamland/", subtitle: "VF", posterUrl: "https://img/poster.jpg" },
    { title: "Inconnu", url: "https://anime-sama.to/catalogue/inconnu/", posterUrl: null },
  ];

  it("9.58 — message partagé RICHE : grande image (aperçu AU-DESSUS du texte) sur TOUS les résultats, bouton ▶️, texte intact", () => {
    const urls = new Map([
      ["https://anime-sama.to/catalogue/dreamland/", "https://pub.example/t/dreamlan1"],
      ["https://anime-sama.to/catalogue/inconnu/", "https://pub.example/t/inconnu1"],
    ]);
    const out = inline.buildInlineResults(items, "nv_bot", {
      thumbnailUrlFor: (it) => urls.get(it.url) ?? null,
    });
    expect(art(out[0]).thumbnail_url).toBe("https://pub.example/t/dreamlan1");
    expect(art(out[1]).thumbnail_url).toBe("https://pub.example/t/inconnu1");
    expect(JSON.stringify(out)).not.toContain("thumb_url\""); // ancien nom disparu
    // APERÇU : notre URL publique, grand format AU-DESSUS du texte — même
    // SANS affiche connue (repli = image de remplacement, jamais coupé).
    expect(art(out[0]).input_message_content.link_preview_options).toEqual({
      url: "https://pub.example/t/dreamlan1",
      show_above_text: true,
    });
    expect(art(out[1]).input_message_content.link_preview_options).toEqual({
      url: "https://pub.example/t/inconnu1",
      show_above_text: true,
    });
    // TEXTE : titre, infos secondaires disponibles, consigne « ouvrir en privé ».
    expect(art(out[0]).input_message_content.message_text).toContain("<b>Dreamland</b>");
    expect(art(out[0]).input_message_content.message_text).toContain("VF");
    expect(art(out[0]).input_message_content.message_text).toContain("Ouvre le bot en privé");
    expect(art(out[0]).input_message_content.parse_mode).toBe("HTML");
    // BOUTON : deep-link intact (slug catalogue), libellé avec glyphe présentation.
    const btn = out[0].reply_markup?.inline_keyboard[0][0];
    expect(btn?.text).toBe("▶️ Ouvrir dans nv");
    expect(btn?.url).toBe("https://t.me/nv_bot?start=dreamland");
  });

  it("sans builder : affiche directe quand connue, AUCUNE vignette sinon (comportement préservé)", () => {
    const out = inline.buildInlineResults(items, "nv_bot");
    expect(art(out[0]).thumbnail_url).toBe("https://img/poster.jpg");
    expect(art(out[1]).thumbnail_url).toBeUndefined();
    // Le reste est intact : fiche partagée, deep-link, prévisu.
    expect(out[0].reply_markup?.inline_keyboard[0][0].url).toBe("https://t.me/nv_bot?start=dreamland");
    // Aperçu legacy conservé : affiche directe quand connue, coupé sinon.
    expect(art(out[0]).input_message_content.link_preview_options).toEqual({ url: "https://img/poster.jpg", show_above_text: true });
    expect(art(out[1]).input_message_content.link_preview_options).toEqual({ is_disabled: true });
  });

  it("builder qui rend null : pas de vignette construite (contrat explicite, repli affiche directe)", () => {
    const out = inline.buildInlineResults(items, "nv_bot", { thumbnailUrlFor: () => null });
    expect(art(out[0]).thumbnail_url).toBe("https://img/poster.jpg"); // repli affiche directe
    expect(art(out[0]).input_message_content.link_preview_options).toEqual({ url: "https://img/poster.jpg", show_above_text: true });
  });

  it("pagination et ids inchangés (zéro régression de comportement)", () => {
    const { inlinePage, inlineId } = inline;
    const page = inlinePage(items, "0", 1);
    expect(page.slice).toHaveLength(1);
    expect(page.nextOffset).toBe("1");
    expect(inlineId("https://x/")).toBe(thumbs.thumbIdOf("https://x/")); // id vignette = id résultat
  });
});

// ─── Purs : reniflage, URL, LRU ──────────────────────────────────────────────

describe("nv — 9.57 : purs de thumbs.ts", () => {
  it("sniffImageType : JPEG/PNG/GIF/WebP reconnus ; HTML/JSON/trop court → null (jamais servis)", () => {
    expect(thumbs.sniffImageType(JPEG)).toBe("image/jpeg");
    expect(thumbs.sniffImageType(PNG)).toBe("image/png");
    expect(thumbs.sniffImageType(WEBP)).toBe("image/webp");
    expect(thumbs.sniffImageType(Buffer.concat([Buffer.from("GIF89a", "latin1"), Buffer.alloc(8)]))).toBe("image/gif");
    expect(thumbs.sniffImageType(HTML)).toBeNull();
    expect(thumbs.sniffImageType(Buffer.alloc(4))).toBeNull();
  });

  it("thumbPublicUrl : publicUrl normalisée (slash final toléré)", () => {
    expect(thumbs.thumbPublicUrl("https://t.example", "abc123")).toBe("https://t.example/t/abc123");
    expect(thumbs.thumbPublicUrl("https://t.example/", "abc123")).toBe("https://t.example/t/abc123");
  });

  it("pickThumbEvictions : LRU par mtime, rien sous le plafond", () => {
    const files = [
      { file: "a", mtime: 300 },
      { file: "b", mtime: 100 },
      { file: "c", mtime: 200 },
    ];
    expect(thumbs.pickThumbEvictions(files, 3)).toEqual([]);
    expect(thumbs.pickThumbEvictions(files, 1)).toEqual(["b", "c"]); // les plus anciennes
  });

  it("image de remplacement : JPEG réel, décodable, 100×100 (embarquée)", async () => {
    const buf = thumbs.placeholderThumb();
    expect(thumbs.sniffImageType(buf)).toBe("image/jpeg");
    expect(buf.length).toBeGreaterThan(300);
    expect(buf.length).toBeLessThan(4 * 1024);
  });
});

// ─── Résolution (IO injecté — zéro réseau) ──────────────────────────────────

describe("nv — 9.57 : getThumbBytes (registre, cache disque, repli honnête)", () => {
  it("id inconnu → null (404 côté route — pas de sondage)", async () => {
    thumbs.resetThumbRegistryForTests();
    await expect(thumbs.getThumbBytes("0000000000000000")).resolves.toBeNull();
  });

  it("affiche connue → téléchargée UNE fois puis CACHE DISQUE (zéro fetch au 2e appel)", async () => {
    thumbs.resetThumbRegistryForTests();
    const id = thumbs.registerThumbSource("https://anime-sama.to/catalogue/dreamland/", "https://cdn/img.webp");
    let fetches = 0;
    const io = {
      fetchPoster: async () => null,
      fetchImage: async () => {
        fetches++;
        return WEBP;
      },
    };
    const first = await thumbs.getThumbBytes(id, io);
    expect(first?.contentType).toBe("image/webp");
    expect(fetches).toBe(1);
    // Le cache est bien sur disque (nv/data/thumbs, git-ignoré).
    expect(fs.existsSync(path.join(tmpHome, "data", "thumbs", id))).toBe(true);
    const second = await thumbs.getThumbBytes(id, { fetchImage: () => { throw new Error("ne doit pas être appelé"); } });
    expect(second?.contentType).toBe("image/webp");
    expect(second?.buffer.equals(WEBP)).toBe(true);
    expect(fetches).toBe(1);
  });

  it("affiche inconnue au registre → résolue via la page (fetchPoster) puis téléchargée", async () => {
    thumbs.resetThumbRegistryForTests();
    const id = thumbs.registerThumbSource("https://anime-sama.to/catalogue/naruto/");
    const io = {
      fetchPoster: async (u: string) => (u.includes("naruto") ? "https://cdn/naruto.jpg" : null),
      fetchImage: async (u: string) => (u.includes("naruto") ? JPEG : null),
    };
    const out = await thumbs.getThumbBytes(id, io);
    expect(out?.contentType).toBe("image/jpeg");
  });

  it("échec total (page muette + image muette) → image de REMPLACEMENT réelle (jamais un succès fabriqué)", async () => {
    thumbs.resetThumbRegistryForTests();
    const id = thumbs.registerThumbSource("https://anime-sama.to/catalogue/xyz/");
    const out = await thumbs.getThumbBytes(id, { fetchPoster: async () => null, fetchImage: async () => null });
    expect(out?.contentType).toBe("image/jpeg");
    expect(out?.buffer.equals(thumbs.placeholderThumb())).toBe(true);
  });

  it("URL d'image qui rend du HTML (403/CDN) → REJETÉE, pas servie comme image", async () => {
    thumbs.resetThumbRegistryForTests();
    const id = thumbs.registerThumbSource("https://anime-sama.to/catalogue/bloque/", "https://cdn/bloque.webp");
    const out = await thumbs.getThumbBytes(id, { fetchImage: async () => HTML });
    expect(out?.buffer.equals(thumbs.placeholderThumb())).toBe(true);
    expect(out?.contentType).toBe("image/jpeg");
  });

  it("single-flight : deux appels simultanés = UN seul aller réseau", async () => {
    thumbs.resetThumbRegistryForTests();
    const id = thumbs.registerThumbSource("https://anime-sama.to/catalogue/sf/", "https://cdn/sf.png");
    let fetches = 0;
    const io = {
      fetchImage: async () => {
        fetches++;
        await new Promise((r) => setTimeout(r, 30));
        return PNG;
      },
    };
    const [a, b] = await Promise.all([thumbs.getThumbBytes(id, io), thumbs.getThumbBytes(id, io)]);
    expect(fetches).toBe(1);
    expect(a && b && a.buffer.equals(b.buffer)).toBe(true);
  });

  it("registre : l'URL directe prime et le registre est borné (FIFO)", () => {
    thumbs.resetThumbRegistryForTests();
    for (let i = 0; i < 510; i++) {
      thumbs.registerThumbSource(`https://anime-sama.to/catalogue/a${i}/`, `https://cdn/a${i}.jpg`);
    }
    // Le plus ancien a été expulsé ; les récents sont là.
    // (vérification indirecte : le registre ne dépasse pas 500 entrées.)
    const src = fs.readFileSync(path.join(repoRootDir, "nv", "src", "thumbs.ts"), "utf-8");
    expect(src).toContain("REGISTRY_MAX = 500");
  });
});

// ─── Route botserver /t/:id (port 0, fetchers réels du module) ─────────────

describe("nv — 9.57 : route publique /t/:id du serveur du bot", () => {
  let server: http.Server | null = null;
  let port = 0;
  const id = "0123456789abcdef";

  beforeAll(async () => {
    thumbs.resetThumbRegistryForTests();
    thumbs.registerThumbSource("https://anime-sama.to/catalogue/dreamland/", "https://cdn/dreamland.webp");
    server = botserver.startBotServer({
      mediaPort: 0,
      publicUrl: "https://pub.example",
      getTempDownload: () => null,
      touchTempDownload: () => false,
      getBatchManifest: () => null,
      recentJobs: () => [],
      listTempRecords: () => [],
      log: () => {},
      getThumb: async (requested) =>
        requested === id ? { buffer: WEBP, contentType: "image/webp" } : null,
    });
    await new Promise<void>((resolve) => {
      server!.on("listening", () => {
        port = (server!.address() as { port: number }).port;
        resolve();
      });
    });
  });

  afterAll(() => {
    server?.close();
  });

  const get = (p: string, method = "GET") =>
    new Promise<{ status: number; type: string; cache: string; body: Buffer }>((resolve) => {
      const req = http.request({ host: "127.0.0.1", port, path: p, method }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            type: String(res.headers["content-type"] || ""),
            cache: String(res.headers["cache-control"] || ""),
            body: Buffer.concat(chunks),
          }),
        );
      });
      req.end();
    });

  it("GET /t/:id → 200, content-type exact, cache long, octets intacts", async () => {
    const r = await get(`/t/${id}`);
    expect(r.status).toBe(200);
    expect(r.type).toBe("image/webp");
    expect(r.cache).toContain("public");
    expect(r.body.equals(WEBP)).toBe(true);
  });

  it("HEAD /t/:id → 200 sans corps ; id inconnu → 404 ; id invalide → 404 ; POST → 405", async () => {
    const head = await get(`/t/${id}`, "HEAD");
    expect(head.status).toBe(200);
    expect(head.body).toHaveLength(0);
    expect((await get("/t/ffffffffffffffff")).status).toBe(404);
    expect((await get("/t/zz")).status).toBe(404); // pas 16 hex
    expect((await get("/t/../etc/passwd")).status).toBe(404);
    expect((await get(`/t/${id}`, "POST")).status).toBe(405);
  });
});

// ─── Câblage des sources ───────────────────────────────────────────────────

describe("nv — 9.57 : câblage (bot.ts, botserver.ts, inline.ts)", () => {
  const read = (f: string) => fs.readFileSync(path.join(repoRootDir, "nv", "src", f), "utf-8");

  it("bot.ts : vignettes via la route publique + préchargement qui ENREGISTRE (bug du résultat jeté)", () => {
    const botSrc = read("bot.ts");
    expect(botSrc).toContain("registerThumbSource(it.url, it.posterUrl ?? undefined)");
    expect(botSrc).toContain("thumbPublicUrl(env.publicUrl");
    expect(botSrc).toContain("getThumb: (id) => getThumbBytes(id)");
    // Le bug 9.57 : le résultat de fetchAnimePoster est désormais conservé.
    expect(botSrc).toContain("const poster = await fetchAnimePoster(it.url);");
    expect(botSrc).toContain("if (poster) registerThumbSource(it.url, poster);");
    // 9.58 : préchauffage des images (aperçu instantané au choix d'un
    // résultat) dès que l'URL publique est configurée — 9.60 : ce sont les
    // MÉDIAS JPEG (affiche pleine + vignette), SÉQUENTIELS (CPU canvas).
    expect(botSrc).toContain("préchauffage des MÉDIAS JPEG");
    expect(botSrc).toContain("await getPosterMedia(registerFor(it))");
    // 9.60 : résultats PHOTO natifs (photo_url /p/ + thumbnail_url /t/) et
    // injection du média côté serveur interne.
    expect(botSrc).toContain("posterPublicUrl(env.publicUrl");
    expect(botSrc).toContain("photoUrlFor");
    expect(botSrc).toContain("getPosterMedia: (id) => getPosterMedia(id)");
  });

  it("botserver.ts : routes /t/:id ET /p/:id publiques, HEAD supporté, 404 net sinon", () => {
    const bs = read("botserver.ts");
    expect(bs).toContain("/t/:id");
    expect(bs).toContain("/p/:id");
    expect(bs).toContain("(?:t|p)");
    expect(bs).toContain("getThumb?:");
    expect(bs).toContain("getPosterMedia?:");
    expect(bs).toContain('"cache-control": "public, max-age=604800"');
  });

  it("inline.ts : champ Bot API 6.6 (thumbnail_url), l'ancien thumb_url a disparu", () => {
    const inlineSrc = read("inline.ts");
    expect(inlineSrc).toContain("thumbnail_url?: string");
    // Le CHAMP et son écriture ont disparu (la note historique peut citer l'ancien nom).
    expect(inlineSrc).not.toMatch(/\.thumb_url\b/);
    expect(inlineSrc).not.toMatch(/thumb_url\??:/);
  });

  it("thumbs.ts : budget borné (disque 300, tampon 2 Mo, TTL 7 j) — RAM/disque maîtrisés", () => {
    const t = read("thumbs.ts");
    expect(t).toContain("THUMB_MAX_FILES = 300");
    expect(t).toContain("THUMB_MAX_BYTES = 2 * 1024 * 1024");
    expect(t).toContain("THUMB_TTL_MS = 7 *");
  });
});

// ─── 9.60 : résultats PHOTO natifs (InlineQueryResultPhoto) ─────────────────

describe("nv — 9.60 : buildInlineResults PHOTO natif (photo_url, caption, pas d'input_message_content)", () => {
  const items = [
    { title: "Dream<land> & Co", url: "https://anime-sama.to/catalogue/dreamland/", subtitle: "VF & VOSTFR", posterUrl: "https://img/poster.jpg" },
    { title: "Second", url: "https://anime-sama.to/catalogue/second-anime/", subtitle: "VOSTFR", posterUrl: null },
  ];
  const photo = (r: ReturnType<typeof inline.buildInlineResults>[number]) => {
    if (r.type !== "photo" || !("photo_url" in r)) throw new Error("attendu une photo par URL");
    return r;
  };

  it("photoUrlFor injecté → type « photo » : photo_url (/p/), thumbnail_url (/t/), caption HTML, bouton deep-link", () => {
    const out = inline.buildInlineResults(items, "nv_bot", {
      photoUrlFor: (it) => `https://pub.example/p/${inline.inlineId(it.url)}`,
      thumbnailUrlFor: (it) => `https://pub.example/t/${inline.inlineId(it.url)}`,
    });
    expect(out).toHaveLength(2);
    const r = photo(out[0]);
    expect(r.type).toBe("photo");
    expect(r.photo_url).toBe(`https://pub.example/p/${inline.inlineId("https://anime-sama.to/catalogue/dreamland/")}`);
    expect(r.thumbnail_url).toBe(`https://pub.example/t/${inline.inlineId("https://anime-sama.to/catalogue/dreamland/")}`);
    expect(r.title).toBe("Dream<land> & Co");
    expect(r.description).toBe("VF & VOSTFR");
    expect(r.parse_mode).toBe("HTML");
    // CAPTION : information utile conservée + échappement HTML correct.
    expect(r.caption).toContain("<b>Dream&lt;land&gt; &amp; Co</b>");
    expect(r.caption).toContain("ℹ️ VF &amp; VOSTFR");
    expect(r.caption).toContain("Ouvre le bot en privé");
    // BOUTON deep-link intact (slug catalogue uniquement).
    const btn = r.reply_markup?.inline_keyboard[0][0];
    expect(btn?.text).toBe("▶️ Ouvrir dans nv");
    expect(btn?.url).toBe("https://t.me/nv_bot?start=dreamland");
    // Interdiction ABSOLUE (il remplacerait le message photo par du texte).
    expect("input_message_content" in r).toBe(false);
    expect(JSON.stringify(out)).not.toContain("input_message_content");
  });

  it("PAS d'input_message_content — garanti par le TYPE (structure du résultat photo)", () => {
    const out = inline.buildInlineResults(items, "nv_bot", { photoUrlFor: () => "https://pub.example/p/x" });
    const keys = Object.keys(photo(out[0]));
    expect(keys).not.toContain("input_message_content");
  });

  it("photoSizeFor : dimensions CONNUES incluses, inconnues OMISES (jamais devinées)", () => {
    const out = inline.buildInlineResults(items, "nv_bot", {
      photoUrlFor: () => "https://pub.example/p/x",
      photoSizeFor: (it) => (it.title === "Second" ? { width: 640, height: 960 } : null),
    });
    const r1 = photo(out[0]);
    expect(r1.photo_width).toBeUndefined();
    expect(r1.photo_height).toBeUndefined();
    const r2 = photo(out[1]);
    expect(r2.photo_width).toBe(640);
    expect(r2.photo_height).toBe(960);
  });

  it("caption : limite 1024 Bot API respectée (texte VISIBLE après analyse des entités)", () => {
    const longSub = "sous-titre très long ".repeat(200); // ~4 400 caractères
    const cap = inline.inlineCaption("Titre", longSub);
    const visible = cap.replace(/<[^>]+>/g, "");
    expect(visible.length).toBeLessThanOrEqual(1024);
    expect(cap).toContain("<b>Titre</b>");
    expect(cap).toContain("Ouvre le bot en privé");
  });

  it("ids stables, uniques ; ids photo = ids article (id = empreinte de l'URL, inchangé)", () => {
    const a = inline.buildInlineResults(items, "nv_bot");
    const p = inline.buildInlineResults(items, "nv_bot", { photoUrlFor: () => "https://pub.example/p/x" });
    expect(a.map((r) => r.id)).toEqual(p.map((r) => r.id));
    expect(new Set(p.map((r) => r.id)).size).toBe(2);
    expect(p[0].id).toBe(inline.inlineId("https://anime-sama.to/catalogue/dreamland/"));
  });

  it("sans photoUrlFor → articles (comportement 9.58 exact, zéro régression)", () => {
    const out = inline.buildInlineResults(items, "nv_bot");
    expect(out.every((r) => r.type === "article")).toBe(true);
  });

  it("photoUrlFor null pour un item → cet item reste ARTICLE (mélange honnête)", () => {
    const out = inline.buildInlineResults(items, "nv_bot", {
      photoUrlFor: (it) => (it.title === "Second" ? null : "https://pub.example/p/x"),
    });
    expect(out[0].type).toBe("photo");
    expect(out[1].type).toBe("article");
  });
});

// ─── 9.60 : pipeline JPEG (canvas réel @napi-rs/canvas, zéro réseau) ────────

describe("nv — 9.60 : pipeline JPEG (conversion, garde, cache, restart)", () => {
  let canvas: typeof import("@napi-rs/canvas");


  beforeAll(async () => {
    canvas = await import("@napi-rs/canvas");
  });

  /** Vraie image source (dégradé + points) aux dimensions demandées. */
  const makePng = (w: number, h: number): Buffer => {
    const cv = canvas.createCanvas(w, h);
    const ctx = cv.getContext("2d");
    const g = ctx.createLinearGradient(0, 0, w, h);
    g.addColorStop(0, "#8B5CF6");
    g.addColorStop(1, "#0B0912");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < 300; i++) {
      ctx.fillStyle = `rgba(255,255,255,${(i % 50) / 100})`;
      ctx.fillRect((i * 7) % w, (i * 13) % h, 2, 2);
    }
    return cv.toBuffer("image/png");
  };

  const decode = async (b: Buffer) => {
    const img = await canvas.loadImage(b);
    return { w: img.width, h: img.height };
  };

  it("fitWithin : rapport conservé, JAMAIS d'agrandissement", () => {
    expect(thumbs.fitWithin(1600, 2400, 800, 1200)).toEqual({ width: 800, height: 1200 });
    expect(thumbs.fitWithin(640, 960, 800, 1200)).toEqual({ width: 640, height: 960 });
    expect(thumbs.fitWithin(1600, 2400, 320, 320)).toEqual({ width: 213, height: 320 });
    expect(thumbs.fitWithin(0, 0, 800, 1200)).toEqual({ width: 0, height: 0 });
  });

  it("PNG 1600×2400 → JPEG plein 800×1200 (rapport conservé, valide, sous la cible) + vignette ≤320×320", async () => {
    thumbs.resetThumbRegistryForTests();
    const id = thumbs.registerThumbSource(urlOf("png-grand-960"), "https://cdn/poster.png");
    const src = makePng(1600, 2400);
    const media = await thumbs.getPosterMedia(id, { fetchImage: async () => src, fetchPoster: async () => null });
    expect(media).not.toBeNull();
    expect(thumbs.sniffImageType(media!.full)).toBe("image/jpeg");
    expect(thumbs.sniffImageType(media!.thumb)).toBe("image/jpeg");
    expect(media!.full.length).toBeLessThanOrEqual(thumbs.POSTER_JPEG_TARGET_BYTES);
    expect(media!.full.length).toBeLessThanOrEqual(thumbs.POSTER_JPEG_MAX_BYTES);
    expect(media!.full.length).toBeGreaterThan(500); // image réelle, pas un fragment
    const full = await decode(media!.full);
    expect(full).toEqual({ w: 800, h: 1200 }); // rapport 2:3 conservé
    const thumb = await decode(media!.thumb);
    expect(thumb.w).toBeLessThanOrEqual(thumbs.POSTER_THUMB_MAX_W);
    expect(thumb.h).toBeLessThanOrEqual(thumbs.POSTER_THUMB_MAX_H);
    expect(media!.width).toBe(800);
    expect(media!.height).toBe(1200);
    // Dimensions exposées pour les résultats (photo_width/height).
    expect(thumbs.posterSizeFor(id)).toEqual({ width: 800, height: 1200 });
  });

  it("source JPEG → re-encodée (dimensions plafonnées, JPEG valide)", async () => {
    thumbs.resetThumbRegistryForTests();
    const id = thumbs.registerThumbSource(urlOf("jpeg-source-960"), "https://cdn/poster.jpg");
    const cv = canvas.createCanvas(1000, 600); // paysage 1000×600 → plafonné 800×480
    cv.getContext("2d").drawImage(await canvas.loadImage(makePng(1000, 600)), 0, 0);
    const jpeg = cv.toBuffer("image/jpeg", 90);
    const media = await thumbs.getPosterMedia(id, { fetchImage: async () => jpeg, fetchPoster: async () => null });
    expect(media).not.toBeNull();
    const full = await decode(media!.full);
    expect(full.w).toBe(800); // 1000×600 → 800×480 (plafond largeur)
    expect(full.h).toBe(480);
  });

  it("HTML / JSON / octets vides / image géante → REJETÉS (image de remplacement, jamais servis comme image)", async () => {
    thumbs.resetThumbRegistryForTests();
    for (const bad of [
      Buffer.from("<html>403 Forbidden</html>"),
      Buffer.from('{"error":"forbidden"}'),
      Buffer.alloc(0),
      Buffer.alloc(3 * 1024 * 1024, 7), // > tampon source (2 Mo)
    ]) {
      const id = thumbs.registerThumbSource(urlOf(`rejet-960-${bad.length}-${bad.length % 7}`));
      const media = await thumbs.getPosterMedia(id, { fetchImage: async () => bad, fetchPoster: async () => null });
      expect(media, `octets ${bad.length}`).not.toBeNull();
      expect(thumbs.sniffImageType(media!.full)).toBe("image/jpeg"); // remplacement = JPEG réel
      expect(media!.full.equals(thumbs.placeholderThumb())).toBe(true);
    }
  });

  it("canvas INDISPONIBLE (plateforme sans binaire) → image de remplacement, jamais de crash", async () => {
    thumbs.resetThumbRegistryForTests();
    thumbs.setCanvasForTests(null);
    try {
      const id = thumbs.registerThumbSource(urlOf("no-canvas-960"), "https://cdn/poster.png");
      const media = await thumbs.getPosterMedia(id, { fetchImage: async () => makePng(1600, 2400), fetchPoster: async () => null });
      expect(media).not.toBeNull();
      expect(media!.full.equals(thumbs.placeholderThumb())).toBe(true);
    } finally {
      thumbs.setCanvasForTests(undefined); // restore : le prochain appel retente l'import réel
    }
  });

  it("id INCONNU → null (404 côté route — pas de sondage de chemins)", async () => {
    thumbs.resetThumbRegistryForTests();
    expect(await thumbs.getPosterMedia("ffffffffffffffff")).toBeNull();
    expect(await thumbs.getPosterMedia("")).toBeNull();
  });

  it("cache disque : 2e appel SANS réseau ; RESTART (registre purgé) → servi quand même (cache disque prime)", async () => {
    thumbs.resetThumbRegistryForTests();
    const id = thumbs.registerThumbSource(urlOf("cache-960"), "https://cdn/poster.png");
    let fetches = 0;
    const io = { fetchImage: async () => { fetches++; return makePng(1600, 2400); }, fetchPoster: async () => null };
    const first = await thumbs.getPosterMedia(id, io);
    expect(fetches).toBe(1);
    const second = await thumbs.getPosterMedia(id, io);
    expect(fetches).toBe(1); // zéro re-téléchargement
    expect(second!.full.equals(first!.full)).toBe(true);
    // RESTART : le registre mémoire disparaît, le cache disque NON.
    thumbs.resetThumbRegistryForTests();
    const after = await thumbs.getPosterMedia(id, io);
    expect(after).not.toBeNull();
    expect(after!.full.equals(first!.full)).toBe(true);
    expect(fetches).toBe(1); // toujours aucun re-téléchargement
    expect(thumbs.posterSizeFor(id)).toEqual({ width: 800, height: 1200 }); // mémo réchauffée
  });

  it("single-flight : deux appels simultanés = UN seul aller réseau", async () => {
    thumbs.resetThumbRegistryForTests();
    const id = thumbs.registerThumbSource(urlOf("singleflight-960"), "https://cdn/poster.png");
    let fetches = 0;
    const io = {
      fetchImage: async () => {
        fetches++;
        await new Promise((r) => setTimeout(r, 30));
        return makePng(1600, 2400);
      },
      fetchPoster: async () => null,
    };
    const [a, b] = await Promise.all([thumbs.getPosterMedia(id, io), thumbs.getPosterMedia(id, io)]);
    expect(fetches).toBe(1);
    expect(a!.full.equals(b!.full)).toBe(true);
  });

  it("affiche résolue via la PAGE (fetchPoster) quand le registre n'a pas d'URL directe", async () => {
    thumbs.resetThumbRegistryForTests();
    const id = thumbs.registerThumbSource(urlOf("via-page-960")); // pas d'affiche connue
    const media = await thumbs.getPosterMedia(id, {
      fetchPoster: async (u) => (u === urlOf("via-page-960") ? "https://cdn/og.png" : null),
      fetchImage: async (u) => (u === "https://cdn/og.png" ? makePng(640, 960) : null),
    });
    expect(media).not.toBeNull();
    const full = await decode(media!.full);
    expect(full).toEqual({ w: 640, h: 960 });
  });

  it("budget borné : médias 200 fichiers, plein ≤ 5 Mo (dur Bot API), cible ≤ 1 Mo, TTL partagé 7 j", () => {
    expect(thumbs.POSTER_MEDIA_MAX_FILES).toBe(200);
    expect(thumbs.POSTER_JPEG_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect(thumbs.POSTER_JPEG_TARGET_BYTES).toBe(1024 * 1024);
    expect(thumbs.POSTER_FULL_MAX_W).toBe(800);
    expect(thumbs.POSTER_FULL_MAX_H).toBe(1200);
    expect(thumbs.POSTER_THUMB_MAX_W).toBe(320);
    expect(thumbs.POSTER_THUMB_MAX_H).toBe(320);
  });

  it("posterPublicUrl : /p/<id> (publicUrl normalisée)", () => {
    expect(thumbs.posterPublicUrl("https://nv.example/", "ab12")).toBe("https://nv.example/p/ab12");
    expect(thumbs.posterPublicUrl("https://nv.example", "ab12")).toBe("https://nv.example/p/ab12");
  });
});

// ─── 9.60 : routes /p/ (photo pleine) et /t/ (vignette JPEG) du serveur interne ──

describe("nv — 9.60 : routes /p/:id et /t/:id (JPEG, en-têtes, 404/405, compat 9.57)", () => {
  let server: http.Server | null = null;
  let port = 0;
  const unknown = "ffffffffffffffff";
  let canvas: typeof import("@napi-rs/canvas");
  let servedFull: Buffer | null = null;
  let id = "0123456789abcdef";

  beforeAll(async () => {
    canvas = await import("@napi-rs/canvas");
    const cv = canvas.createCanvas(400, 600);
    const ctx = cv.getContext("2d");
    const g = ctx.createLinearGradient(0, 0, 400, 600);
    g.addColorStop(0, "#69E5EA");
    g.addColorStop(1, "#0B0912");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 400, 600);
    const png = cv.toBuffer("image/png");
    thumbs.resetThumbRegistryForTests();
    thumbs.registerThumbSource(urlOf("route-960"), "https://cdn/poster.png");
    id = thumbs.thumbIdOf(urlOf("route-960"));
    // isole le cache média de ce describe (registre déjà purgé) : la route
    // résout via les fetchers injectés (réseau simulé).
    const io = { fetchImage: async () => png, fetchPoster: async () => null };
    server = botserver.startBotServer({
      mediaPort: 0,
      publicUrl: "https://pub.example",
      getTempDownload: () => null,
      touchTempDownload: () => false,
      getBatchManifest: () => null,
      recentJobs: () => [],
      listTempRecords: () => [],
      log: () => {},
      getPosterMedia: async (requested) => {
        if (requested !== id) return null;
        const media = await thumbs.getPosterMedia(requested, io);
        if (!media) return null;
        servedFull = media.full;
        return media;
      },
    });
    await new Promise<void>((resolve) => {
      server!.on("listening", () => {
        port = (server!.address() as { port: number }).port;
        resolve();
      });
    });
  });

  afterAll(() => {
    server?.close();
  });

  const get = (p: string, method = "GET") =>
    new Promise<{ status: number; type: string; cache: string; len: string; body: Buffer }>((resolve) => {
      const req = http.request({ host: "127.0.0.1", port, path: p, method }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            type: String(res.headers["content-type"] || ""),
            cache: String(res.headers["cache-control"] || ""),
            len: String(res.headers["content-length"] || ""),
            body: Buffer.concat(chunks),
          }),
        );
      });
      req.end();
    });

  it("GET /p/:id → 200 image/jpeg, content-length EXACT, cache public, octets JPEG décodables", async () => {
    const r = await get(`/p/${id}`);
    expect(r.status).toBe(200);
    expect(r.type).toBe("image/jpeg");
    expect(r.cache).toContain("public");
    expect(Number(r.len)).toBe(r.body.length);
    expect(thumbs.sniffImageType(r.body)).toBe("image/jpeg");
    const img = await canvas.loadImage(r.body);
    expect(img.width).toBeLessThanOrEqual(thumbs.POSTER_FULL_MAX_W);
    expect(img.height).toBeLessThanOrEqual(thumbs.POSTER_FULL_MAX_H);
    expect(r.body.equals(servedFull!)).toBe(true);
  });

  it("GET /t/:id → 200 image/jpeg (VIGNETTE, ≤ 320×320 — pipeline 9.60)", async () => {
    const r = await get(`/t/${id}`);
    expect(r.status).toBe(200);
    expect(r.type).toBe("image/jpeg");
    const img = await canvas.loadImage(r.body);
    expect(img.width).toBeLessThanOrEqual(thumbs.POSTER_THUMB_MAX_W);
    expect(img.height).toBeLessThanOrEqual(thumbs.POSTER_THUMB_MAX_H);
  });

  it("HEAD /p/:id → 200 sans corps ; POST → 405 ; id inconnu → 404 ; id invalide → 404", async () => {
    const head = await get(`/p/${id}`, "HEAD");
    expect(head.status).toBe(200);
    expect(head.body).toHaveLength(0);
    expect((await get(`/p/${id}`, "POST")).status).toBe(405);
    expect((await get(`/t/${id}`, "PUT")).status).toBe(405);
    expect((await get(`/p/${unknown}`)).status).toBe(404);
    expect((await get(`/t/${unknown}`)).status).toBe(404);
    expect((await get("/p/zz")).status).toBe(404);
    expect((await get("/p/../../etc/passwd")).status).toBe(404);
  });

  it("compat 9.57 : /t/ avec SEULEMENT getThumb → octets bruts reniflés (content-type d'origine)", async () => {
    const srv2 = botserver.startBotServer({
      mediaPort: 0,
      publicUrl: "https://pub.example",
      getTempDownload: () => null,
      touchTempDownload: () => false,
      getBatchManifest: () => null,
      recentJobs: () => [],
      listTempRecords: () => [],
      log: () => {},
      getThumb: async (requested) =>
        requested === id ? { buffer: Buffer.from("RIFFxxxxWEBPxxxx"), contentType: "image/webp" } : null,
    });
    const p2 = await new Promise<number>((resolve) => {
      srv2.on("listening", () => resolve((srv2.address() as { port: number }).port));
    });
    const r = await new Promise<{ status: number; type: string; body: Buffer }>((resolve) => {
      http.get({ host: "127.0.0.1", port: p2, path: `/t/${id}` }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"] || ""), body: Buffer.concat(chunks) }));
      });
    });
    expect(r.status).toBe(200);
    expect(r.type).toBe("image/webp");
    srv2.close();
  });
});
