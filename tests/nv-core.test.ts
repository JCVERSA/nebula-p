import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";

/**
 * nv — tests du noyau : callbacks (codec 64 octets, grille, pagination),
 * accès (bot privé), env (parser, masquage, liste blanche), pipeline pur
 * (panneauAnime, sous-chemin frère, page vivante, miroirs par épisode).
 */

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-core-"));
  process.env.NV_HOME = tmpDir;
});

afterAll(() => {
  delete process.env.NV_HOME;
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

describe("nv — callbacks (Telegram, ≤ 64 octets)", () => {
  it("codec : aller-retour complet de chaque scope", async () => {
    const { encodeCb, decodeCb } = await import("../nv/src/cb.js");
    const cases = [
      { scope: "res", index: 7 },
      { scope: "lang", lang: "VF" as const },
      { scope: "sez", index: 3 },
      { scope: "ep", episode: 48 },
      { scope: "pg", page: 12 },
      { scope: "dl", episode: 21, quality: "480P" },
      { scope: "cancel" as const },
    ];
    for (const cb of cases) {
      const encoded = encodeCb(cb as any);
      expect(encoded.length).toBeLessThanOrEqual(64);
      expect(decodeCb(encoded)).toEqual(cb);
    }
  });

  it("données malformées → null (jamais de crash sur un callback forgé)", async () => {
    const { decodeCb } = await import("../nv/src/cb.js");
    for (const bad of ["", "zzz", "r|", "r|abc", "l|XX", "d|12", "d|x|480P", "||||"]) {
      expect(decodeCb(bad), bad).toBeNull();
    }
  });

  it("grille : 48 épisodes → pages de 30, rangées de 5", async () => {
    const { episodeGridRows, pageCountFor, paginationRow } = await import("../nv/src/cb.js");
    expect(pageCountFor(48)).toBe(2);
    const page0 = episodeGridRows(48, 0);
    expect(page0).toHaveLength(6);
    expect(page0[0]).toEqual(["1", "2", "3", "4", "5"]);
    expect(page0[5]).toEqual(["26", "27", "28", "29", "30"]);
    const page1 = episodeGridRows(48, 1);
    expect(page1).toHaveLength(4); // 18 épisodes restants → 4 rangées
    expect(page1[0]).toEqual(["31", "32", "33", "34", "35"]);
    expect(page1[3]).toEqual(["46", "47", "48"]);

    const nav = paginationRow(48, 0);
    expect(nav.map((b) => b.label)).toEqual(["1/2", "⏩"]);
    const navLast = paginationRow(48, 1);
    expect(navLast.map((b) => b.label)).toEqual(["⏪", "2/2"]);
    expect(paginationRow(10, 0)).toEqual([]); // une seule page → pas de nav
  });
});

describe("nv — accès : bot PRIVÉ (un seul id servi)", () => {
  it("owner configuré : lui seul passe", async () => {
    const { isOwnerFrom } = await import("../nv/src/access.js");
    expect(isOwnerFrom(111111, "111111")).toBe(true);
    expect(isOwnerFrom(222222, "111111")).toBe(false);
    expect(isOwnerFrom("111111", "111111")).toBe(true);
    expect(isOwnerFrom(undefined, "111111")).toBe(false);
  });

  it("NON configuré → personne (fail-safe, pas d'ouverte à tous)", async () => {
    const { isOwnerFrom } = await import("../nv/src/access.js");
    expect(isOwnerFrom(111111, "")).toBe(false);
    expect(isOwnerFrom(111111, undefined as any)).toBe(false);
  });
});

describe("nv — env (parser + masquage dashboard)", () => {
  it("parse commentaires, guillemets, espaces", async () => {
    const { parseNvEnvRaw } = await import("../nv/src/env.js");
    const parsed = parseNvEnvRaw(
      ["# commentaire", "NV_OWNER_ID=12345", 'NV_TELEGRAM_TOKEN="abc:def"', "NV_PORT = 3002 ", "INVALIDE"].join("\n"),
    );
    expect(parsed.NV_OWNER_ID).toBe("12345");
    expect(parsed.NV_TELEGRAM_TOKEN).toBe("abc:def");
    expect(parsed.NV_PORT).toBe("3002");
    expect(parsed.INVALIDE).toBeUndefined();
  });

  it("secrets masqués, jamais renvoyés en clair ; écriture 0600", async () => {
    const { maskNvEnvForDashboard, writeNvEnvFile, readNvEnvFile, NV_ENV_KEYS } = await import("../nv/src/env.js");
    writeNvEnvFile({ NV_TOKEN: "secret-panel", NV_OWNER_ID: "42" });
    const onDisk = readNvEnvFile();
    expect(onDisk.NV_TOKEN).toBe("secret-panel");
    const masked = maskNvEnvForDashboard(onDisk);
    expect(masked.NV_TOKEN.value).toBe("••••••••");
    expect(JSON.stringify(masked)).not.toContain("secret-panel");
    // Les clés hors liste blanche ne traversent pas l'écriture.
    expect(Object.keys(onDisk).every((k) => (NV_ENV_KEYS as readonly string[]).includes(k))).toBe(true);
    const mode = fs.statSync(path.join(tmpDir, ".env")).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});

describe("nv — pipeline pur (portages exacts de novobox.ts)", () => {
  it("panneauAnime → saisons avec langue structurelle", async () => {
    const { parseSeasonsFromHtml } = await import("../nv/src/pipeline.js");
    const html = `panneauAnime("Saison 1", "saison1/vostfr"); panneauAnime("Saison 2", "saison2/vf"); panneauAnime("Nom", "url");`;
    const seasons = parseSeasonsFromHtml("https://anime-sama.example/anime/tougen-anki/", html);
    expect(seasons).toHaveLength(2);
    expect(seasons[0]).toMatchObject({ name: "Saison 1", subPath: "saison1/vostfr", language: "VOSTFR" });
    expect(seasons[1]).toMatchObject({ name: "Saison 2", subPath: "saison2/vf", language: "VF" });
    expect(seasons[0].url).toBe("https://anime-sama.example/anime/tougen-anki/saison1/vostfr/");
  });

  it("sous-chemin frère (9.23) : vf↔vostfr, et descendant direct", async () => {
    const { samaSiblingLanguageSubPath } = await import("../nv/src/pipeline.js");
    expect(samaSiblingLanguageSubPath("saison1/vostfr", "VF")).toBe("saison1/vf");
    expect(samaSiblingLanguageSubPath("saison1/vf", "VOSTFR")).toBe("saison1/vostfr");
    expect(samaSiblingLanguageSubPath("saison1", "VF")).toBe("saison1/vf");
    expect(samaSiblingLanguageSubPath("saison1/vf", "VF")).toBeNull();
  });

  it("signature d'une page saison vivante (vs 404)", async () => {
    const { samaSeasonPageLooksReal } = await import("../nv/src/pipeline.js");
    expect(samaSeasonPageLooksReal("var epsJeton = 'x'; lien:123")).toBe(true);
    expect(samaSeasonPageLooksReal("panneauAnime(...)")).toBe(true);
    expect(samaSeasonPageLooksReal("Page introuvable")).toBe(false);
    expect(samaSeasonPageLooksReal("")).toBe(false);
  });

  it("miroirs d'un épisode : position dans chaque liste", async () => {
    const { mirrorsForEpisode } = await import("../nv/src/pipeline.js");
    const lists: Record<number, string[]> = {
      1: ["u1-1", "u1-2", "u1-3"],
      2: ["", "u2-2"],
    };
    expect(mirrorsForEpisode(lists, 2)).toEqual(["u1-2", "u2-2"]);
    expect(mirrorsForEpisode(lists, 1)).toEqual(["u1-1"]);
    expect(mirrorsForEpisode(lists, 3)).toEqual(["u1-3"]);
    expect(mirrorsForEpisode(lists, 9)).toEqual([]);
  });

  it("nom de fichier : nettoyé et formaté", async () => {
    const { buildEpisodeFilename } = await import("../nv/src/pipeline.js");
    const name = buildEpisodeFilename("Tougen Anki", "VF", "480P", "S01", 21);
    expect(name).toBe("Tougen_Anki_VF_480P_S01_E21.mp4");
    expect(buildEpisodeFilename('Bad/Name:*?"', "VF", "480P", "S01", 3)).not.toMatch(/[/\\:*?"<>]/);
  });
});
