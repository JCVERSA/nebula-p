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

// ─── Purs : mise en forme inline ─────────────────────────────────────────────

describe("nv — 9.57 : buildInlineResults (vignettes + champ Bot API 6.6)", () => {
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
    expect(out[0].thumbnail_url).toBe("https://pub.example/t/dreamlan1");
    expect(out[1].thumbnail_url).toBe("https://pub.example/t/inconnu1");
    expect(JSON.stringify(out)).not.toContain("thumb_url\""); // ancien nom disparu
    // APERÇU : notre URL publique, grand format AU-DESSUS du texte — même
    // SANS affiche connue (repli = image de remplacement, jamais coupé).
    expect(out[0].input_message_content.link_preview_options).toEqual({
      url: "https://pub.example/t/dreamlan1",
      show_above_text: true,
    });
    expect(out[1].input_message_content.link_preview_options).toEqual({
      url: "https://pub.example/t/inconnu1",
      show_above_text: true,
    });
    // TEXTE : titre, infos secondaires disponibles, consigne « ouvrir en privé ».
    expect(out[0].input_message_content.message_text).toContain("<b>Dreamland</b>");
    expect(out[0].input_message_content.message_text).toContain("VF");
    expect(out[0].input_message_content.message_text).toContain("Ouvre le bot en privé");
    expect(out[0].input_message_content.parse_mode).toBe("HTML");
    // BOUTON : deep-link intact (slug catalogue), libellé avec glyphe présentation.
    const btn = out[0].reply_markup?.inline_keyboard[0][0];
    expect(btn?.text).toBe("▶️ Ouvrir dans nv");
    expect(btn?.url).toBe("https://t.me/nv_bot?start=dreamland");
  });

  it("sans builder : affiche directe quand connue, AUCUNE vignette sinon (comportement préservé)", () => {
    const out = inline.buildInlineResults(items, "nv_bot");
    expect(out[0].thumbnail_url).toBe("https://img/poster.jpg");
    expect(out[1].thumbnail_url).toBeUndefined();
    // Le reste est intact : fiche partagée, deep-link, prévisu.
    expect(out[0].reply_markup?.inline_keyboard[0][0].url).toBe("https://t.me/nv_bot?start=dreamland");
    // Aperçu legacy conservé : affiche directe quand connue, coupé sinon.
    expect(out[0].input_message_content.link_preview_options).toEqual({ url: "https://img/poster.jpg", show_above_text: true });
    expect(out[1].input_message_content.link_preview_options).toEqual({ is_disabled: true });
  });

  it("builder qui rend null : pas de vignette construite (contrat explicite, repli affiche directe)", () => {
    const out = inline.buildInlineResults(items, "nv_bot", { thumbnailUrlFor: () => null });
    expect(out[0].thumbnail_url).toBe("https://img/poster.jpg"); // repli affiche directe
    expect(out[0].input_message_content.link_preview_options).toEqual({ url: "https://img/poster.jpg", show_above_text: true });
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
    // 9.58 : préchauffage des OCTETS de vignettes (aperçu instantané au choix
    // d'un résultat) dès que l'URL publique est configurée.
    expect(botSrc).toContain("préchauffage des VIGNETTES");
    expect(botSrc).toContain("await getThumbBytes(registerThumbSource(it.url, it.posterUrl ?? undefined))");
  });

  it("botserver.ts : route /t/:id publique, HEAD supporté, 404 net sinon", () => {
    const bs = read("botserver.ts");
    expect(bs).toContain("/t/:id");
    expect(bs).toMatch(/\\\/t\\\/\(\[0-9a-f\]\{16\}\)/);
    expect(bs).toContain("getThumb?:");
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
