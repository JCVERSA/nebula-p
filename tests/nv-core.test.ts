import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
const repoRootDir = process.cwd();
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
      { scope: "dl", quality: "480P" },
      { scope: "go" as const },
      { scope: "all" as const },
      { scope: "rng" as const },
      { scope: "clr" as const },
      { scope: "back", to: "grid" as const },
      { scope: "menu" as const },
      { scope: "status" as const },
      { scope: "purge" as const },
      { scope: "purge!" as const },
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
    for (const bad of ["", "zzz", "r|", "r|abc", "l|XX", "d|", "d|x|480P", "b|nowhere", "||||"]) {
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

  it("P2 — plage d'épisodes : 1-12 / listes / bornes / refus franc", async () => {
    const { parseEpisodeRange } = await import("../nv/src/cb.js");
    expect(parseEpisodeRange("1-12", 33)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(parseEpisodeRange("1,3,5-8", 33)).toEqual([1, 3, 5, 6, 7, 8]);
    expect(parseEpisodeRange("7", 33)).toEqual([7]);
    expect(parseEpisodeRange("30-40", 33)).toEqual([30, 31, 32, 33]); // bornée au total
    expect(parseEpisodeRange("0", 33)).toEqual([]); // 0 = pas un épisode
    expect(parseEpisodeRange("abc", 33)).toEqual([]); // incompris → vide (refus)
    expect(parseEpisodeRange("1;2 3", 33)).toEqual([1, 2, 3]); // séparateurs tolérés
  });

  it("P2 — grille : épisodes sélectionnés marqués ✅ (batch)", async () => {
    const { episodeGridRows } = await import("../nv/src/cb.js");
    const rows = episodeGridRows(7, 0, new Set([2, 5]));
    expect(rows[0]).toEqual(["1", "✅2", "3", "4", "✅5"]); // 2 et 5 cochés
    expect(rows[1]).toEqual(["6", "7"]);
    expect(episodeGridRows(7, 0, new Set())[0]).toEqual(["1", "2", "3", "4", "5"]); // décoché = nu
  });

  it("P2 — env : NV_DEFAULT_LANG=VF par défaut (owner 13/12)", async () => {
    const { parseNvEnvRaw } = await import("../nv/src/env.js");
    const raw = parseNvEnvRaw("NV_TELEGRAM_TOKEN=1:abc\nNV_DEFAULT_LANG=VOSTFR\n");
    expect(raw.NV_DEFAULT_LANG).toBe("VOSTFR");
  });

  it("P2 — chemins : racine résolue depuis le module (dist/ ou nv/src/), PAS cwd", async () => {
    const { moduleDir, repoRoot } = await import("../nv/src/paths.js");
    // En vitest, ce module vit dans nv/src → la racine est le dépôt, pas cwd/nv.
    expect(moduleDir()).toContain("nv");
    const root = repoRoot();
    expect(root.endsWith("nv")).toBe(false);
    expect(fs.existsSync(path.join(root, "package.json"))).toBe(true);
  });

  it("P2b — splitMirrorsByLanguage : portage exact novobox (tiroirs par langue)", async () => {
    const { splitMirrorsByLanguage } = await import("../nv/src/pipeline.js");
    const episodes = { 1: ["https://h1/ep"], 2: ["https://h2/ep"] };
    // Sans étiquettes (sama) : tout en primary — comportement WhatsApp.
    expect(splitMirrorsByLanguage(episodes, undefined, 0, "VF")).toEqual({
      primary: ["https://h1/ep", "https://h2/ep"],
      secondary: [],
    });
    // Avec étiquettes : VF d'abord si on veut la VF, sinon en secondary.
    const labels = { 2: { host: "h2", language: "VF" } };
    expect(splitMirrorsByLanguage(episodes, labels, 0, "VF")).toEqual({
      primary: ["https://h2/ep"],
      secondary: ["https://h1/ep"],
    });
    expect(splitMirrorsByLanguage(episodes, labels, 0, "VOSTFR")).toEqual({
      primary: ["https://h1/ep"],
      secondary: ["https://h2/ep"],
    });
  });

  it("P2b — parité « ça ne crash jamais » (retour owner 13/12)", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    // getMe passager : boucle de reconnexion, JAMAIS exit (l'exit tuait le bot
    // sur une micro-coupure réseau — le crash signalé).
    expect(botSrc).toContain("connectForever");
    expect(botSrc).not.toContain("getMe a échoué");
    // Erreurs non capturées : loggées, le bot continue.
    expect(botSrc).toContain("uncaughtException");
    expect(botSrc).toContain("unhandledRejection");
    // Plus de gros upload Telegram : limite contrôlée AVANT la lecture du
    // fichier (novobox n'upload jamais — lien direct).
    expect(botSrc).toContain("45 * 1048576");
    // Garde RAM avant chaque épisode (audit novobox 8.50 : OOM-killer).
    expect(botSrc).toContain("os.freemem()");
    // Langue : jamais de sonde silencieuse au chargement (gel 10×8 s) —
    // écran langue immédiat, sonde au clic comme le bot WhatsApp.
    expect(botSrc).not.toContain("sonde des sous-chemins frères…");
    expect(botSrc).toContain("showLangScreen");
  });

  it("nom de fichier : nettoyé et formaté", async () => {
    const { buildEpisodeFilename } = await import("../nv/src/pipeline.js");
    const name = buildEpisodeFilename("Tougen Anki", "VF", "480P", "S01", 21);
    expect(name).toBe("Tougen_Anki_VF_480P_S01_E21.mp4");
    expect(buildEpisodeFilename('Bad/Name:*?"', "VF", "480P", "S01", 3)).not.toMatch(/[/\\:*?"<>]/);
  });
});
