/**
 * 9.18nnn — couverture réelle de la recherche voir-anime (retour terrain 18/10).
 *
 * « .a rezero » ne remontait que 2 entrées (le catalogue en a ~6) et des
 * animes existants répondaient « aucun résultat » :
 *  - on n'interrogeait pas la vraie recherche du site (formulaire Madara =
 *    ?s=…&post_type=wp-manga) mais la recherche WordPress générique, qui
 *    ne matche pas « Re:Zero » avec la requête « rezero » (les deux-points) ;
 *  - l'écran VF masquait les entrées VOSTFR sans le dire ;
 *  - tout titre « Re:… » se groupait sous la base « re » (colon trop permissif).
 *
 * 9.18ooo (terrain 18/10 04:22 « ça n'a pas changé ») : la recherche trouvait
 * bien 5 entrées mais 3 (VOSTFR) restaient invisibles à l'écran VF par défaut
 * → écran MIXTE : VF d'abord, VOSTFR ensuite, tout numéroté ; slug nu du site
 * = page VOSTFR ; la sélection auto garde la préférence VF (pickVaQuickAutoChoice).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiranimeSearchResult } from "../src/bot/services/voiranimeClient.js";
import fs from "fs";
import path from "path";
import { mkdtempSync, rmSync } from "fs";
import os from "os";

let axiosGetMock: ReturnType<typeof vi.fn>;
let axiosPostMock: ReturnType<typeof vi.fn>;

let dataDir: string;

beforeEach(() => {
  axiosGetMock = vi.fn();
  axiosPostMock = vi.fn();
  // 9.41 : l'index catalogue as est persisté sur disque — isolement
  // obligatoire (sinon un test persiste, le suivant ressert l'index).
  dataDir = mkdtempSync(path.join(os.tmpdir(), "nv-va-41-"));
  process.env.NEBULA_DATA_DIR = dataDir;
  vi.resetModules();
  vi.doMock("axios", () => ({ default: { post: axiosPostMock, get: axiosGetMock } }));
  vi.doMock("../src/bot/urlSafety.js", async (importOriginal) => {
    const orig = await importOriginal<Record<string, unknown>>();
    return { ...orig, isSafeDownloadUrl: vi.fn(async () => true) };
  });
});

afterEach(() => {
  vi.doUnmock("axios");
  vi.doUnmock("../src/bot/urlSafety.js");
  delete process.env.NEBULA_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

async function loadClient() {
  return await import("../src/bot/services/voiranimeClient.js");
}

const items = (cards: Array<[slug: string, title: string]>): string =>
  cards
    .map(
      ([slug, title]) =>
        `<div class='search-item' onclick="location.href='/${slug}.html'"><span class='search-title'>${title}</span></div>`,
    )
    .join("\n");

const EP_MAP = JSON.stringify({
  vf: { "1": { vidzy: "https://vidzy.live/embed-a.html" } },
  vostfr: { "1": { vidzy: "https://vidzy.live/embed-b.html" } },
});
const VOSTFR_ONLY_MAP = JSON.stringify({
  vostfr: { "1": { vidzy: "https://vidzy.live/embed-b.html" } },
});

const S1 = "140001-rezero-kara-saison-1-2020";
const S2 = "140002-rezero-kara-saison-2-2021";
const S3 = "140003-rezero-kara-saison-3-2022";
const S4 = "140004-rezero-kara-saison-4-2023";
const REEDIT = "150009-rezero-re-edit-2021";
const ONEPIECE = "160009-one-piece-saison-1-1999";

describe("DLE — voiranimeSearch : recherche AJAX + sonde de langue (manga_episodes_api)", () => {
  it("POST search.php avec la query encodée ; fiches mixtes dédoublées en jumeaux VF + ~vostfr", async () => {
    axiosPostMock.mockImplementation(async (_url: string, body: URLSearchParams) => {
      const q = body.get("query") || "";
      if (q === "rezero") return { status: 200, data: items([[S2, "Re:Zero kara Hajimeru Isekai Seikatsu - Saison 2 (2021)"], [REEDIT, "Re:ZERO -Starting Life in Another World- (Re-Edit)"], [S2, "Re:Zero kara Hajimeru Isekai Seikatsu - Saison 2 (2021)"]]) };
      return { status: 200, data: items([[S1, "Re:Zero kara Hajimeru Isekai Seikatsu - Saison 1 (2020)"]]) };
    });
    axiosGetMock.mockImplementation(async (url: string) => {
      if (url.includes(`id=${REEDIT.split("-")[0]}`)) return { status: 200, data: VOSTFR_ONLY_MAP };
      return { status: 200, data: EP_MAP };
    });
    const { voiranimeSearch } = await loadClient();

    const results = await voiranimeSearch("rezero");

    // Fiche mixte S2 → VF + jumeau VOSTFR ; re-edit VOSTFR seul → 1 entrée.
    expect(results.map((r: { slug: string }) => r.slug)).toEqual([S2, `${S2}~vostfr`, REEDIT]);
    expect(results.map((r: { language?: "VF" | "VOSTFR" | null }) => r.language)).toEqual(["VF", "VOSTFR", "VOSTFR"]);
    // Un SEUL appel réseau de recherche (le doublon HTML est dédupliqué).
    expect(axiosPostMock).toHaveBeenCalledTimes(1);
    const [url, body] = axiosPostMock.mock.calls[0] as [string, URLSearchParams];
    expect(url).toContain("/engine/ajax/search.php");
    expect(body.get("query")).toBe("rezero");
    // La sonde de langue est passée par l API episodes (une fois par fiche).
    const probed = axiosGetMock.mock.calls.map((c: unknown[]) => String(c[0])).filter((u) => u.includes("manga_episodes_api.php"));
    expect(probed).toHaveLength(2);
  });

  it("la sonde de langue échoue → les fiches restent, sans langue (jamais perdues)", async () => {
    axiosPostMock.mockResolvedValue({ status: 200, data: items([[S1, "Re:Zero - Saison 1 (2020)"], [S2, "Re:Zero - Saison 2 (2021)"]]) });
    axiosGetMock.mockRejectedValue(new Error("timeout"));
    const { voiranimeSearch } = await loadClient();
    const results = await voiranimeSearch("rezero");
    expect(results.map((r: { slug: string }) => r.slug)).toEqual([S1, S2]);
    expect(results.every((r: { language?: "VF" | "VOSTFR" | null }) => r.language === null)).toBe(true);
  });

  it("échec réseau de la recherche → liste vide honnête (pas d exception)", async () => {
    axiosPostMock.mockRejectedValue(new Error("network down"));
    const { voiranimeSearch } = await loadClient();
    await expect(voiranimeSearch("rezero")).resolves.toEqual([]);
  });

  it("la recherche répond mais 0 entrée → liste vide (vraie absence)", async () => {
    axiosPostMock.mockResolvedValue({ status: 200, data: "<html>rien</html>" });
    const { voiranimeSearch } = await loadClient();
    const results = await voiranimeSearch("zzzzz");
    expect(results).toEqual([]);
  });
});

describe("DLE — parseVoiranimeSearch : fragments search-item (onclick)", () => {
  it("un onclick location.href='/{newsid}-{slug}.html' est résolu sur l'origine", async () => {
    const { parseVoiranimeSearch } = await loadClient();
    const out = parseVoiranimeSearch(
      `<div class='search-item' onclick="location.href='/${S1}.html'"><span class='search-title'>Re:Zero - Saison 1</span></div>`,
    );
    expect(out).toHaveLength(1);
    expect(out[0].slug).toBe(S1);
    expect(out[0].url).toBe(`https://voiranime.homes/${S1}.html`);
    expect(out[0].title).toBe("Re:Zero - Saison 1");
  });

  it("sans .search-title, le alt de l'image de garde le titre", async () => {
    const { parseVoiranimeSearch } = await loadClient();
    const out = parseVoiranimeSearch(
      `<div class='search-item' onclick="location.href='/${S1}.html'"><img alt="Re:Zero - Saison 1"/></div>`,
    );
    expect(out[0].title).toBe("Re:Zero - Saison 1");
  });
});

describe("9.18nnn — organizeVfSelection : « Re:… » ne se coupe plus sur les deux-points", () => {
  it("les saisons d'un même « Re:Zero » se groupent, le Re-Edit est un groupe à part", async () => {
    const { organizeVfSelection } = await loadClient();
    const entries = [
      { title: "Re:Zero kara Hajimeru Isekai Seikatsu - Saison 1 (2020)", url: "u1", slug: S1, isVf: true },
      { title: "Re:Zero kara Hajimeru Isekai Seikatsu - Saison 2 (2021)", url: "u2", slug: S2, isVf: true },
      { title: "Re:ZERO -Starting Life in Another World- (Re-Edit)", url: "u3", slug: REEDIT, isVf: true },
    ];
    const out = organizeVfSelection(entries);
    const base = (slug: string) => out.find((o) => o.result.slug === slug)!.baseTitle;
    expect(base(S1)).toBe(base(S2)); // même anime, même base (deux-points préservés)
    expect(base(REEDIT)).not.toBe(base(S1)); // œuvre distincte
    expect(out.find((o) => o.result.slug === S1)!.label).toContain("Saison 1");
    expect(out.find((o) => o.result.slug === S2)!.label).toContain("Saison 2");
  });
});

describe("9.18ooo — organizeVfScreen : écran mixte, rien de trouvé n'est masqué", () => {
  it("2 VF + 2 VOSTFR → les 4 entrées, VF d'abord, étiquettes bilingues, note d'orientation", async () => {
    const { organizeVfScreen } = await import("../src/bot/commands/novabox.js");
    const mixed = [
      { title: "X S1", url: "https://voir-anime.to/anime/x-vf/", slug: "x-vf", isVf: true, language: "VF" },
      { title: "X S2", url: "https://voir-anime.to/anime/x-s2-vf/", slug: "x-s2-vf", isVf: true, language: "VF" },
      { title: "X S1", url: "https://voir-anime.to/anime/x/", slug: "x", isVf: false, language: "VOSTFR" },
      { title: "X S2", url: "https://voir-anime.to/anime/x-s2/", slug: "x-s2", isVf: false, language: "VOSTFR" },
    ] as never[];
    const screen = organizeVfScreen(mixed);
    expect(screen.results).toHaveLength(4); // TOUT est montré (terrain 18/10 : « ça n'a pas changé »)
    expect(screen.results.slice(0, 2).every((r: { language?: string | null }) => r.language === "VF")).toBe(true);
    expect(screen.results.slice(2).every((r: { language?: string | null }) => r.language === "VOSTFR")).toBe(true);
    const allLabels = Array.from(screen.labels!.values());
    expect(allLabels).toHaveLength(4);
    expect(allLabels.slice(0, 2).every((l: string) => l.includes("(VF)"))).toBe(true);
    expect(allLabels.slice(2).every((l: string) => l.includes("(VOSTFR)"))).toBe(true);
    expect(screen.note).toContain("2");
    expect(screen.note).toContain("VOSTFR");
  });

  it("tout VF → étiquettes sans marque de langue, pas de note (rendu 9.9 inchangé)", async () => {
    const { organizeVfScreen } = await import("../src/bot/commands/novabox.js");
    const allVf = [
      { title: "X Saison 1", url: "u1", slug: "x-vf", isVf: true, language: "VF" },
      { title: "X Saison 2", url: "u2", slug: "x-s2-vf", isVf: true, language: "VF" },
    ] as never[];
    const screen = organizeVfScreen(allVf);
    expect(screen.results).toHaveLength(2);
    expect(screen.note).toBeNull();
    expect(Array.from(screen.labels!.values()).every((l: string) => !l.includes("("))).toBe(true);
  });

  it("aucune VF → tout ce que le catalogue propose, organisé (saisons regroupées)", async () => {
    const { organizeVfScreen } = await import("../src/bot/commands/novabox.js");
    const noVf = [
      { title: "X Saison 2", url: "u2", slug: "x-2", isVf: false, language: "VOSTFR" },
      { title: "X Saison 1", url: "u1", slug: "x", isVf: false, language: "VOSTFR" },
    ] as never[];
    const screen = organizeVfScreen(noVf);
    expect(screen.results).toHaveLength(2); // rien n'est masqué
    expect(screen.results[0]).toMatchObject({ slug: "x" }); // Saison 1 avant Saison 2
    expect(screen.labels!.get(screen.results[0] as never)).toContain("Saison 1");
    expect(screen.note).toContain("Aucune entrée VF");
  });
});

describe("9.46 — limite de débit DLE (429) : coupe-circuit + cause honnête", () => {
  it("429 sur la RECHERCHE → l'erreur remonte (jamais un faux « 0 résultat ») ; fenêtre : zéro nouvelle requête réseau", async () => {
    const err429 = Object.assign(new Error("Request failed with status code 429"), { response: { status: 429 } });
    axiosPostMock.mockRejectedValueOnce(err429);
    const { voiranimeSearch } = await loadClient();

    // 1er appel : le site répond 429 — l'échec est HONNÊTE (rejet), pas [].
    await expect(voiranimeSearch("naruto")).rejects.toThrow(/429/);
    expect(axiosPostMock).toHaveBeenCalledTimes(1);

    // 2e appel dans la fenêtre de 60 s : fast-fail (coupe-circuit), le site
    // n'est PAS martelé — le compteur réseau ne bouge plus.
    await expect(voiranimeSearch("boruto")).rejects.toThrow(/limite de débit/);
    expect(axiosPostMock).toHaveBeenCalledTimes(1);
  });

  it("429 sur l'API EPISODES → [] + cause exacte gardée (écran honnête), plus d'échec muet", async () => {
    const err429 = Object.assign(new Error("Request failed with status code 429"), { response: { status: 429 } });
    axiosGetMock.mockRejectedValueOnce(err429);
    const { voiranimeEpisodes, lastVoiranimeEpisodesFailure } = await loadClient();

    const eps = await voiranimeEpisodes("https://voiranime.homes/1499029-fiche.html");

    expect(eps).toEqual([]);
    expect(lastVoiranimeEpisodesFailure()).toBe("HTTP 429");
  });
});

describe("9.18nnn — la note vit aussi dans l'écran standard (source)", () => {
  it("les DEUX écrans (rapide et standard) rendent vfScreen?.note", () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), "src/bot/commands/novabox.ts"), "utf-8");
    const hits = src.split("vfScreen?.note").length - 1;
    expect(hits).toBeGreaterThanOrEqual(2);
  });
});

describe("9.18ppp — complétion de franchise : les saisons ratées par la recherche sont retrouvées", () => {
  /** Résultat d une vraie requete « rezero » : S2 (mixte) + le Re-Edit. */
  const TERRAIN: VoiranimeSearchResult[] = [
    { title: "Re:Zero kara Hajimeru Isekai Seikatsu - Saison 2 (2021)", url: `https://voiranime.homes/${S2}.html`, slug: S2, isVf: true, language: "VF" },
    { title: "Re:Zero kara Hajimeru Isekai Seikatsu - Saison 2 (2021)", url: `https://voiranime.homes/${S2}.html`, slug: `${S2}~vostfr`, isVf: false, language: "VOSTFR" },
    { title: "Re:ZERO -Starting Life in Another World- (Re-Edit)", url: `https://voiranime.homes/${REEDIT}.html`, slug: REEDIT, isVf: false, language: "VOSTFR" },
  ];

  it("LE CAS TERRAIN : S1/S3/S4 (et leurs jumeaux VOSTFR) retrouvées via le titre de base, bruit filtré", async () => {
    axiosPostMock.mockImplementation(async (_url: string, body: URLSearchParams) => {
      const q = body.get("query") || "";
      if (q === "rezero") return { status: 200, data: items([[S2, "x"], [REEDIT, "x"]]) };
      // Recherche par titre de franchise (complétion) — avec du bruit.
      return { status: 200, data: items([[S1, "Re:Zero kara Hajimeru Isekai Seikatsu - Saison 1 (2020)"], [S2, "x"], [S3, "x"], [S4, "x"], [ONEPIECE, "One Piece"]]) };
    });
    axiosGetMock.mockImplementation(async (url: string) => {
      if (url.includes(`id=${REEDIT.split("-")[0]}`)) return { status: 200, data: VOSTFR_ONLY_MAP };
      return { status: 200, data: EP_MAP };
    });
    const { completeVoiranimeFranchises } = await loadClient();

    const out = await completeVoiranimeFranchises(TERRAIN);

    const slugs = out.map((r) => r.slug);
    expect(slugs).toContain(S1); // Saison 1 — invisible avant
    expect(slugs).toContain(S3); // Saison 3 — invisible avant
    expect(slugs).toContain(S4); // la saison la plus récente
    expect(slugs).toContain(`${S1}~vostfr`); // VOSTFR complétées aussi
    expect(slugs).toContain(`${S4}~vostfr`);
    expect(slugs).not.toContain(ONEPIECE); // bruit filtré (base ≠ franchise)
    expect(slugs).toHaveLength(9); // 3 terrain + 6 retrouvées, dédupliquées
  });

  it("échec réseau de la complétion → liste inchangée (jamais de régression)", async () => {
    axiosPostMock.mockRejectedValue(new Error("network down"));
    const { completeVoiranimeFranchises } = await loadClient();
    await expect(completeVoiranimeFranchises(TERRAIN)).resolves.toHaveLength(3);
  });

  it("INTÉGRATION : searchAnimeBySource(« rezero », « va ») → les 4 saisons avec leur langue structurelle", async () => {
    axiosPostMock.mockImplementation(async (_url: string, body: URLSearchParams) => {
      const q = body.get("query") || "";
      if (q === "rezero") return { status: 200, data: items([[S2, "Re:Zero kara Hajimeru Isekai Seikatsu - Saison 2 (2021)"], [REEDIT, "Re:ZERO - (Re-Edit)"]]) };
      return { status: 200, data: items([[S1, "Re:Zero kara Hajimeru Isekai Seikatsu - Saison 1 (2020)"], [S2, "x"], [S3, "x"], [S4, "x"], [ONEPIECE, "One Piece"]]) };
    });
    axiosGetMock.mockImplementation(async (url: string) => {
      if (url.includes(`id=${REEDIT.split("-")[0]}`)) return { status: 200, data: VOSTFR_ONLY_MAP };
      return { status: 200, data: EP_MAP };
    });
    const { searchAnimeBySource } = await import("../src/bot/services/animeSources.js");

    const results = await searchAnimeBySource("rezero", "va");

    expect(results.map((r) => r.slug)).toContain(S4);
    expect(results.find((r) => r.slug === S4)!.language).toBe("VF");
    expect(results.find((r) => r.slug === S4)!.subtitle).toBe("VF");
    expect(results.find((r) => r.slug === `${S4}~vostfr`)!.language).toBe("VOSTFR"); // jumeau
    expect(results[0].language).toBe("VF"); // VF-first inchangé
  });
});

describe("9.18rrr — la VOSTFR vient du catalogue par défaut (voir-anime)", () => {
  it("le détour 9.9 (VOSTFR → autre catalogue) est retiré : la VOSTFR suit le défaut", () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), "src/bot/commands/novabox.ts"), "utf-8");
    expect(src).not.toContain('quickParams.language === "VOSTFR" ? "as"');
    expect(src).toContain("quickParams.source || effectiveDefaultSource()");
  });

  it("organizeVfScreen(explicitVostfr) : entrées VOSTFR organisées, SANS la note « Aucune entrée VF »", async () => {
    const { organizeVfScreen } = await import("../src/bot/commands/novabox.js");
    const vostfrOnly = [
      { title: "X Saison 2", url: "u2", slug: "x-2", isVf: false, language: "VOSTFR" },
      { title: "X Saison 1", url: "u1", slug: "x", isVf: false, language: "VOSTFR" },
    ] as never[];
    const screen = organizeVfScreen(vostfrOnly, { explicitVostfr: true });
    expect(screen.results).toHaveLength(2);
    expect(screen.results[0]).toMatchObject({ slug: "x" }); // saisons triées
    expect(screen.note).toBeNull(); // la VOSTFR était DEMANDÉE : pas de note VF
    expect(screen.labels!.get(screen.results[1] as never)).toContain("Saison 2");
    // Sans l'option (écran par défaut), la note honnête reste là.
    expect(organizeVfScreen(vostfrOnly).note).toContain("Aucune entrée VF");
  });

  it("resolveVostfrRequest : des VOSTFR sur le catalogue par défaut → results, l'autre jamais interrogé", async () => {
    const { resolveVostfrRequest } = await import("../src/bot/commands/novabox.js");
    const va = [
      { title: "X", url: "u1", slug: "x-vf", isVf: true, language: "VF" },
      { title: "X", url: "u2", slug: "x", isVf: false, language: "VOSTFR" }
    ] as never[];
    const r: any = await resolveVostfrRequest("x", va);
    expect(r.kind).toBe("results");
    expect(r.results).toHaveLength(1);
    expect(r.results[0].language).toBe("VOSTFR");
    expect(axiosPostMock).not.toHaveBeenCalled(); // pas de coût réseau inutile
  });

  it("resolveVostfrRequest (owner : bascule AUTO) : aucune VOSTFR → l'autre catalogue est cherché et adopté", async () => {
    // 9.36 : le catalogue as se lit sur la page /catalogue/ (GET).
    axiosGetMock.mockResolvedValue({
      status: 200,
      data: `<a href="https://anime-sama.tv/catalogue/tokyo-ghoul/">
        <img src="https://cdn.jsdelivr.net/gh/Anime-Sama/IMG@img/contenu/thumb/tokyo-ghoul.webp">
        <span>Anime</span>
        <img src="https://cdn.jsdelivr.net/gh/Anime-Sama/IMG@img/autres/flag_jp.png">
        <p>Tokyo Ghoul</p></a>`
    });
    const { resolveVostfrRequest } = await import("../src/bot/commands/novabox.js");
    const va = [{ title: "Tokyo Ghoul", url: "u1", slug: "tokyo-ghoul-vf", isVf: true, language: "VF" }] as never[];
    const r: any = await resolveVostfrRequest("tokyo ghoul", va);
    expect(r.kind).toBe("switched");
    expect(r.results[0].url).toContain("anime-sama.tv/catalogue/tokyo-ghoul/");
    expect(axiosPostMock).not.toHaveBeenCalled(); // fetch.php mort (9.36)
  });

  it("resolveVostfrRequest : VOSTFR absente des DEUX catalogues → message honnête (+ note VF)", async () => {
    axiosGetMock.mockResolvedValue({
      status: 200,
      data: `<a href="https://anime-sama.tv/catalogue/tokyo-ghoul/"><span>Anime</span><p>Tokyo Ghoul</p></a>`
    });
    const { resolveVostfrRequest } = await import("../src/bot/commands/novabox.js");
    const va = [{ title: "X", url: "u1", slug: "x-vf", isVf: true, language: "VF" }] as never[];
    // « x » ne matche aucune fiche du catalogue as → résultat VIDE (pas d'erreur).
    const r: any = await resolveVostfrRequest("x", va);
    expect(r.kind).toBe("missing");
    expect(r.message).toContain("Aucune VOSTFR trouvée");
    expect(r.message).toContain("deux catalogues");
    expect(r.message).toContain("existe en VF"); // le consoler : la VF existe
  });

  it("resolveVostfrRequest : l'autre catalogue injoignable → message dédié, pas d'échec brut", async () => {
    axiosGetMock.mockRejectedValue(new Error("network down"));
    const { resolveVostfrRequest, vostfrAutoMissingMessage } = await import("../src/bot/commands/novabox.js");
    const va = [] as never[];
    const r: any = await resolveVostfrRequest("x", va);
    expect(r.kind).toBe("missing");
    expect(r.message).toContain("injoignable");
    expect(vostfrAutoMissingMessage("x", false, false)).not.toContain("existe en VF");
  });

  it("écran VOSTFR filtré : le wiring garde la liste complète (bascule .a vf retrouve la VF)", async () => {
    const { wireSessionSeasons } = await import("../src/bot/commands/novabox.js");
    const vf = { title: "X Saison 1", url: "https://voir-anime.to/anime/x-vf/", slug: "x-vf", isVf: true, language: "VF" };
    const vostfr = { title: "X Saison 1", url: "https://voir-anime.to/anime/x/", slug: "x", isVf: false, language: "VOSTFR" };
    const session: any = {
      source: "va",
      searchResults: [vostfr], // l'écran n'a montré que la VOSTFR
      fullVaResults: [vf, vostfr], // la liste complète part en session (9.18rrr)
      animeTitle: "X",
      animeUrl: vostfr.url,
      languages: [],
      seasons: []
    };
    const r1: any = await wireSessionSeasons(session, vostfr, "VOSTFR");
    expect(r1.status).toBe("ok");
    expect(r1.language).toBe("VOSTFR");
    expect(session.seasons).toHaveLength(1);
    // Bascule `.a vf` : la saison VF est retrouvée grâce à la liste complète.
    const r2: any = await wireSessionSeasons(session, vf, "VF");
    expect(r2.status).toBe("ok");
    expect(r2.language).toBe("VF");
    expect(session.seasons[0].url).toContain("-vf/");
  });
});

describe("9.18sss — `.a vostfr` / `.a vf` seul : bascule d'écran + mémoire de recherche", () => {
  it("rememberVaSearch / getLastVaSearch : mémoire par utilisateur, TTL = session", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-18T05:00:00Z"));
    try {
      const { rememberVaSearch, getLastVaSearch } = await import("../src/bot/commands/novabox.js");
      const entries = [
        { title: "X S1", url: "u1", slug: "x-vf", isVf: true, language: "VF" },
        { title: "X S1", url: "u2", slug: "x", isVf: false, language: "VOSTFR" }
      ] as never[];
      rememberVaSearch("chatA", "x", entries);
      expect(getLastVaSearch("chatA")?.query).toBe("x");
      expect(getLastVaSearch("chatA")?.results).toHaveLength(2);
      expect(getLastVaSearch("chatB")).toBeNull(); // mémoire par chat
      vi.setSystemTime(new Date("2026-10-18T05:12:00Z")); // +12 min > TTL 10 min
      expect(getLastVaSearch("chatA")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("le handler est branché : mot seul bascule l'écran, la recherche littérale « vostfr » est morte", () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), "src/bot/commands/novabox.ts"), "utf-8");
    expect(src).toContain('firstArg === "vostfr" || firstArg === "vf"');
    expect(src).toContain("getLastVaSearch(sender)");
    expect(src).toContain("rememberVaSearch(sender, matchedQuery");
    expect(src).toContain("bascule vostfr automatique"); // log terrain
  });
});
