import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";

/**
 * 9.56 — intégration réelle des emojis custom (suite de 9.55) :
 *
 *   - manifeste collection.json : couverture 1:1 du registre 9.55 (58 clés,
 *     conservées telles quelles), provenance + licence par entrée ;
 *   - règles Telegram pures : nom du set (_by_<bot>, contraintes), plan
 *     50 + addStickerToSet, ligne NV_CUSTOM_EMOJIS ;
 *   - adaptateur : multipartBody (forme), createNewStickerSet (format
 *     "static" requis, attach://, WebP transportés octet pour octet, retry
 *     429 unique), getStickerSet ;
 *   - câblage : build 3e entrée nv, `nv emoji …`, NV_CUSTOM_EMOJIS dans le
 *     menu `nv env`.
 *
 * Aucun réseau : fetch mocké. Aucun id inventé : le registre reste la seule
 * source des clés, Telegram la seule source des ids.
 */

let tmpHome: string;
let deploy: typeof import("../nv/src/emoji-deploy.js");
let tg: typeof import("../nv/src/tg.js");
let emoji: typeof import("../nv/src/emoji.js");
const repoRootDir = process.cwd();
const collectionPath = path.join(repoRootDir, "nv", "emoji", "collection.json");

beforeAll(async () => {
  tmpHome = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-emoji-deploy-"));
  process.env.NV_HOME = tmpHome;
  deploy = (await import("../nv/src/emoji-deploy.js")) as typeof import("../nv/src/emoji-deploy.js");
  tg = (await import("../nv/src/tg.js")) as typeof import("../nv/src/tg.js");
  emoji = (await import("../nv/src/emoji.js")) as typeof import("../nv/src/emoji.js");
});

afterAll(() => {
  delete process.env.NV_HOME;
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch {}
});

// ─── Manifeste : couverture du registre 9.55 ────────────────────────────────

describe("nv — 9.56 : manifeste collection.json (proposition 58/58)", () => {
  it("couverture 1:1 avec le registre 9.55 — les 58 identifiants sont préservés", () => {
    const manifest = JSON.parse(fs.readFileSync(collectionPath, "utf8"));
    const entries = manifest.entries as { key: string; emojiList: string[]; file: string; license?: { spdx?: string }; source?: { commit?: string; url?: string } }[];
    expect(entries.length).toBe(58);
    const registryKeys = new Set(Object.keys(emoji.CUSTOM_EMOJI_REGISTRY));
    const manifestKeys = new Set(entries.map((e) => e.key));
    expect(manifestKeys.size).toBe(58); // unicité
    for (const k of registryKeys) expect(manifestKeys.has(k)).toBe(true);
    for (const k of manifestKeys) expect(registryKeys.has(k)).toBe(true); // rien d'inventé
  });

  it("chaque entrée : provenance complète (dépôt, commit, URL) + licence MIT + WebP statique", () => {
    const manifest = JSON.parse(fs.readFileSync(collectionPath, "utf8"));
    for (const e of manifest.entries) {
      expect(e.source?.repo).toBe("microsoft/fluentui-emoji");
      expect(e.source?.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(e.source?.url).toContain(e.source.commit);
      expect(e.source?.url).toContain("fluentui-emoji/blob/");
      expect(e.license?.spdx).toBe("MIT");
      expect(e.license?.holder).toBe("Microsoft Corporation");
      expect(e.file).toMatch(/^webp\/[a-z_]+\.webp$/);
      expect(e.emojiList.length).toBeGreaterThanOrEqual(1);
      expect(e.emojiList.length).toBeLessThanOrEqual(20);
    }
  });

  it("loadEmojiCollection : 58 valides, 0 problème (fichiers non exigés en CI)", () => {
    const { entries, issues } = deploy.loadEmojiCollection(path.join(repoRootDir, "nv", "emoji"));
    expect(entries.length).toBe(58);
    expect(issues).toEqual([]);
  });
});

describe("nv — 9.56 : validation du manifeste (fixtures — messages clairs)", () => {
  it("clé inconnue, doublon, emojiList vide, glyphe partagé, WebP absent, non-WebP → problèmes nommés", () => {
    const dir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-emoji-fix-"));
    fs.mkdirSync(path.join(dir, "webp"), { recursive: true });
    fs.writeFileSync(path.join(dir, "webp", "search.webp"), "webp");
    fs.writeFileSync(
      path.join(dir, "collection.json"),
      JSON.stringify({
        entries: [
          { key: "search", emojiList: ["🔎"], file: "webp/search.webp" },
          { key: "search", emojiList: ["🔥"], file: "webp/search.webp" }, // doublon
          { key: "pas_une_cle", emojiList: ["x"], file: "webp/x.webp" }, // hors registre
          { key: "trending", emojiList: [], file: "webp/trending.webp" }, // emojiList vide
          { key: "bolt", emojiList: ["🔎"], file: "webp/bolt.webp" }, // glyphe déjà pris
          { key: "error", emojiList: ["❌"], file: "webp/error.webp" }, // WebP absent (requireFiles)
          { key: "anime", emojiList: ["🎬"], file: "assets/anime.gif" }, // non statique
        ],
      }),
    );
    const { entries, issues } = deploy.loadEmojiCollection(dir, { requireFiles: true });
    expect(entries.map((e) => e.key)).toEqual(["search"]);
    const problems = issues.map((i) => `${i.key}:${i.problem}`);
    expect(problems.some((p) => p.startsWith("pas_une_cle:"))).toBe(true);
    expect(problems.some((p) => p.startsWith("search:doublon"))).toBe(true);
    expect(problems.some((p) => p.startsWith("trending:"))).toBe(true);
    expect(problems.some((p) => p.startsWith("bolt:"))).toBe(true);
    expect(problems.some((p) => p.startsWith("error:WebP absent"))).toBe(true);
    expect(problems.some((p) => p.startsWith("anime:format non statique"))).toBe(true);
    // complétude : les clés du registre absentes sont listées (pas silencieuses)
    expect(problems.some((p) => p.startsWith("favorite:"))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("manifeste illisible → erreur explicite (pas d'écran cassé)", () => {
    const dir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-emoji-bad-"));
    fs.writeFileSync(path.join(dir, "collection.json"), "{pas du json");
    expect(() => deploy.loadEmojiCollection(dir)).toThrow(/manifeste illisible/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ─── Règles Telegram (pures) ────────────────────────────────────────────────

describe("nv — 9.56 : nom du set et plan de déploiement (docs Telegram)", () => {
  it("nom : préfixe_by_botusername, contraintes respectées", () => {
    expect(deploy.stickerSetName("nv_visual", "Nvjcabot")).toBe("nv_visual_by_nvjcabot");
    expect(deploy.stickerSetName("nv_visual", "@MonBot")).toBe("nv_visual_by_monbot");
  });

  it("rejets EXPLICITES : username manquant, trop long, double underscore, première lettre", () => {
    expect(() => deploy.stickerSetName("nv_visual", "")).toThrow(/username inconnu/);
    expect(() => deploy.stickerSetName("n".repeat(60), "treslongnomdebot")).toThrow(/trop long/);
    expect(() => deploy.stickerSetName("nv__visual", "monbot")).toThrow(/double underscore/);
    expect(() => deploy.stickerSetName("1nv", "monbot")).toThrow(/commencer par une lettre/);
  });

  it("plan : 58 entrées → 50 initiaux + 8 addStickerToSet (limite docs)", () => {
    const entries = Array.from({ length: 58 }, (_, i) => ({ i }));
    const plan = deploy.buildDeployPlan(entries);
    expect(plan.initial).toHaveLength(50);
    expect(plan.additions).toHaveLength(8);
    expect(() => deploy.buildDeployPlan([])).toThrow(/collection vide/);
  });

  it("ligne NV_CUSTOM_EMOJIS : paires clé=id", () => {
    expect(deploy.customEmojisConfigValue({ search: "111", trending: "222" })).toBe("search=111,trending=222");
    expect(deploy.customEmojisConfigValue({})).toBe("");
  });

  it("glyphIndex : glyphe → clé (relecture de getStickerSet)", () => {
    const index = deploy.glyphIndex([
      { key: "search", emojiList: ["🔎"] },
      { key: "trending", emojiList: ["🔥"] },
    ] as never[]);
    expect(index.get("🔎")).toBe("search");
    expect(index.get("❔")).toBeUndefined();
  });
});

// ─── Adaptateur Telegram (mock fetch — aucune requête réelle) ───────────────

describe("nv — 9.56 : createNewStickerSet / getStickerSet (multipart, zéro 2e client)", () => {
  it("multipartBody : champs texte + fichiers, fermeture propre du boundary", () => {
    const body = tg.multipartBody("BND", { user_id: "42", stickers: "[1]" }, [
      { name: "f0", filename: "search.webp", contentType: "image/webp", data: Buffer.from([1, 2, 3]) },
    ]);
    const s = body.toString("latin1");
    expect(s.startsWith("--BND\r\n")).toBe(true);
    expect(s).toContain('Content-Disposition: form-data; name="user_id"');
    expect(s).toContain('Content-Disposition: form-data; name="f0"; filename="search.webp"');
    expect(s).toContain("Content-Type: image/webp");
    expect(s.endsWith("--BND--\r\n")).toBe(true);
    expect(body.includes(Buffer.from([1, 2, 3]))).toBe(true); // binaire transporté octet pour octet
  });

  it("createNewStickerSet : InputSticker format static + attach:// + 50 limites + succès", async () => {
    let url = "";
    let contentType = "";
    let bodyBuf: Buffer | null = null;
    const fetchMock = vi.fn(async (u: string, init?: RequestInit) => {
      url = u;
      contentType = String((init?.headers as Record<string, string>)?.["Content-Type"] || "");
      bodyBuf = Buffer.from(init?.body as unknown as Uint8Array);
      return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const api = new tg.TelegramApi("123:TEST");
      const stickers = Array.from({ length: 3 }, (_, i) => ({
        data: Buffer.from([i, i, i]),
        fileName: `k${i}.webp`,
        emojiList: ["🔎"],
        keywords: ["search"],
      }));
      await expect(
        api.createNewStickerSet(7035744108, "nv_visual_by_testbot", "nv — identité visuelle", stickers),
      ).resolves.toBe(true);
      expect(url).toContain("/bot123:TEST/createNewStickerSet");
      expect(contentType).toContain("multipart/form-data; boundary=");
      // UTF-8 : le JSON des InputSticker contient l'emoji (latin1 le corromprait).
      const s = bodyBuf!.toString("utf8");
      expect(s).toContain('name="sticker_type"\r\n\r\ncustom_emoji');
      const inputStickers = JSON.parse(/name="stickers"\r\n\r\n(\[[^\r]+)\r\n/.exec(s)![1]);
      expect(inputStickers).toHaveLength(3);
      expect(inputStickers[0]).toEqual({ sticker: "attach://f0", emoji_list: ["🔎"], keywords: ["search"], format: "static" });
      expect(s).toContain('filename="k0.webp"');
      // Refus net en local si > 50 (la docs rejette côté serveur de toute façon).
      await expect(
        api.createNewStickerSet(1, "x_by_b", "t", Array.from({ length: 51 }, () => stickers[0])),
      ).rejects.toThrow(/1-50/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("createNewStickerSet : 429 → UN seul nouvel essai puis succès (jamais de boucle)", async () => {
    let n = 0;
    const fetchMock = vi.fn(async () => {
      n++;
      if (n === 1) {
        return {
          ok: false,
          status: 429,
          json: async () => ({ ok: false, description: "Too Many Requests: retry after 1" }),
        } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const api = new tg.TelegramApi("123:TEST");
      await expect(
        api.createNewStickerSet(1, "nv_visual_by_b", "t", [
          { data: Buffer.from([9]), fileName: "a.webp", emojiList: ["🔎"] },
        ]),
      ).resolves.toBe(true);
      expect(n).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("createNewStickerSet : erreur Telegram 400 remonte AVEC la description exacte", async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: false,
        status: 400,
        json: async () => ({ ok: false, description: "Bad Request: STICKERSET_INVALID" }),
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const api = new tg.TelegramApi("123:TEST");
      await expect(
        api.createNewStickerSet(1, "nv_visual_by_b", "t", [
          { data: Buffer.from([9]), fileName: "a.webp", emojiList: ["🔎"] },
        ]),
      ).rejects.toThrow("STICKERSET_INVALID");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("addStickerToSet + getStickerSet : formes d'appel (JSON/multipart) conformes", async () => {
    const bodies: { url: string; body?: unknown }[] = [];
    const fetchMock = vi.fn(async (u: string, init?: RequestInit) => {
      bodies.push({ url: u, body: init?.body });
      return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const api = new tg.TelegramApi("123:TEST");
      await expect(
        api.addStickerToSet(7, "nv_visual_by_b", { data: Buffer.from([1]), fileName: "late.webp", emojiList: ["⏳"] }),
      ).resolves.toBe(true);
      const addBody = Buffer.from(bodies[0].body as unknown as Uint8Array).toString("latin1");
      expect(bodies[0].url).toContain("addStickerToSet");
      expect(addBody).toContain('name="sticker"\r\n\r\n{"sticker":"attach://f0"');
      expect(JSON.parse(/name="sticker"\r\n\r\n(\{[^\r]+)\r\n/.exec(addBody)![1]).format).toBe("static");
      expect(addBody).toContain('filename="late.webp"');
    } finally {
      vi.unstubAllGlobals();
    }
    // getStickerSet : appel JSON simple via call()
    const fetchMock2 = vi.fn(async (_u: string, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({ name: "nv_visual_by_b" });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          result: { name: "nv_visual_by_b", title: "t", sticker_type: "custom_emoji", stickers: [{ emoji: "🔎", custom_emoji_id: "5360000000000000000", is_custom_emoji: true }] },
        }),
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock2);
    try {
      const api = new tg.TelegramApi("123:TEST");
      const set = await api.getStickerSet("nv_visual_by_b");
      expect(set.stickers[0].custom_emoji_id).toBe("5360000000000000000");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// ─── Câblage des sources ───────────────────────────────────────────────────

describe("nv — 9.56 : câblage (build, CLI nv, menu env)", () => {
  it("build : 3e entrée nv (dist/nv-emoji.cjs) dans build.sh ET build_nv de nv.sh", () => {
    const buildSh = fs.readFileSync(path.join(repoRootDir, "scripts", "build.sh"), "utf-8");
    expect(buildSh).toContain("nv/src/emoji-deploy-cli.ts");
    expect(buildSh).toContain("dist/nv-emoji.cjs");
    const nvSh = fs.readFileSync(path.join(repoRootDir, "nv", "nv.sh"), "utf-8");
    expect(nvSh).toContain("nv/src/emoji-deploy-cli.ts");
    expect(nvSh).toContain("dist/nv-emoji.cjs");
  });

  it("CLI `nv emoji` (check|deploy|ids) + NV_CUSTOM_EMOJIS au menu `nv env` + validation", () => {
    const nvSh = fs.readFileSync(path.join(repoRootDir, "nv", "nv.sh"), "utf-8");
    expect(nvSh).toContain("cmd_emoji()");
    expect(nvSh).toMatch(/emoji\).*shift.*cmd_emoji/);
    expect(nvSh).toContain("nv emoji check");
    expect(nvSh).toContain('"NV_CUSTOM_EMOJIS|');
    expect(nvSh).toContain("    NV_CUSTOM_EMOJIS)");
  });

  it("scripts convert + preview présents (pipeline indépendant de la source)", () => {
    for (const s of ["nv-emoji-convert.mjs", "nv-emoji-preview.mjs"]) {
      expect(fs.existsSync(path.join(repoRootDir, "scripts", s))).toBe(true);
    }
  });
});
