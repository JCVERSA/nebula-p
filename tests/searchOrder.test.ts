import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";

/**
 * 8.69 (refonte sources choisies) — search routing. ONE catalog per query,
 * chosen by the user: `as` (default) or `va` (WP search). There
 * is NO fallback and nakanime is dormant: an empty result is the answer.
 * 9.36 : la recherche `as` lit la page /catalogue/ réelle (l'endpoint
 * fetch.php est mort sur le domaine principal — HTTP 500 vérifié).
 */

vi.mock("../src/bot/services/nakanimeClient.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/bot/services/nakanimeClient.js")>();
  return { ...orig, nakanimeSearch: vi.fn() };
});

vi.mock("../src/bot/services/voiranimeClient.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/bot/services/voiranimeClient.js")>();
  return { ...orig, voiranimeSearch: vi.fn() };
});

// 9.36 : structure RÉELLE de la page /catalogue/ (cartes : vignette,
// type, drapeaux de langues, titre).
const SAMA_CATALOG_HTML = `
  <a href="https://anime-sama.tv/catalogue/vinland-saga/">
    <img src="https://cdn.jsdelivr.net/gh/Anime-Sama/IMG@img/contenu/thumb/vinland-saga.webp">
    <span>Anime</span>
    <img src="https://cdn.jsdelivr.net/gh/Anime-Sama/IMG@img/autres/flag_jp.png">
    <img src="https://cdn.jsdelivr.net/gh/Anime-Sama/IMG@img/autres/flag_fr.png">
    <p>Vinland Saga</p>
  </a>
  <a href="https://anime-sama.tv/catalogue/tougen-anki/">
    <img src="https://cdn.jsdelivr.net/gh/Anime-Sama/IMG@img/contenu/thumb/tougen-anki.webp">
    <span>Anime</span>
    <img src="https://cdn.jsdelivr.net/gh/Anime-Sama/IMG@img/autres/flag_jp.png">
    <p>Tougen Anki</p>
  </a>`;

let axiosPostMock: ReturnType<typeof vi.fn>;
let axiosGetMock: ReturnType<typeof vi.fn>;

let dataDir: string;

beforeEach(() => {
  axiosPostMock = vi.fn();
  axiosGetMock = vi.fn();
  // 9.41 : l'index catalogue est persisté sur disque — chaque test doit
  // vivre dans son NEBULA_DATA_DIR (sinon un index persisté par un test
  // resservirait au suivant : fausses fiches + échecs honnêtes masqués).
  dataDir = mkdtempSync(path.join(os.tmpdir(), "nv-sama-41-"));
  process.env.NEBULA_DATA_DIR = dataDir;
  // Fresh module registry per test: novabox.js must re-import axios against
  // THIS test's mock (a cached module would keep the previous mock instance).
  vi.resetModules();
  vi.doMock("axios", () => ({ default: { post: axiosPostMock, get: axiosGetMock } }));
});

afterEach(() => {
  vi.doUnmock("axios");
  delete process.env.NEBULA_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

async function loadNovabox() {
  return await import("../src/bot/commands/novabox.js");
}

async function loadFn<T>(path: string, name: string): Promise<T> {
  const mod = await import(/* @vite-ignore */ path);
  return (mod as Record<string, unknown>)[name] as T;
}

describe("searchAnime source routing (8.69)", () => {
  it("the `as` flag searches the as catalog (page /catalogue/) and touches nothing else", async () => {
    axiosGetMock.mockResolvedValue({ status: 200, data: SAMA_CATALOG_HTML });
    const nakanimeSearch0 = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/nakanimeClient.js", "nakanimeSearch");
    const voiranimeSearch0 = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/voiranimeClient.js", "voiranimeSearch");
    nakanimeSearch0.mockClear();
    voiranimeSearch0.mockClear();
    const { searchAnime } = await loadNovabox();

    const results = await searchAnime("vinland", "as");

    expect(results).toHaveLength(1);
    expect(results[0].title).toBe("Vinland Saga");
    expect(results[0].url).toContain("anime-sama.tv/catalogue/vinland-saga/");
    expect(results[0].subtitle).toContain("VOSTFR"); // langues réelles de la carte
    // Le mock get sert AUSSI à la résolution du domaine (lanceur + sonde) :
    // on épingle l'appel catalogue, pas le décompte exact.
    expect(axiosGetMock.mock.calls.some((c: unknown[]) => String(c[0]).includes("/catalogue/"))).toBe(true);
    expect(axiosPostMock).not.toHaveBeenCalled(); // fetch.php mort : jamais rappelé
    const nakanimeSearch = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/nakanimeClient.js", "nakanimeSearch");
    const voiranimeSearch = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/voiranimeClient.js", "voiranimeSearch");
    expect(nakanimeSearch).not.toHaveBeenCalled();
    expect(voiranimeSearch).not.toHaveBeenCalled();
  });

  it("`va` searches the va catalog (VF-first) and never touches the as catalog", async () => {
    const voiranimeSearch = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/voiranimeClient.js", "voiranimeSearch");
    // DLE (12/2026) : les resultats portent leur langue SONDEE (twins).
    voiranimeSearch.mockResolvedValue([
      { title: "Solo Leveling - Saison 1", url: "https://voiranime.homes/165487-solo-leveling-saison-1-2024.html", slug: "165487-solo-leveling-saison-1-2024~vostfr", isVf: false, language: "VOSTFR" },
      { title: "Solo Leveling - Saison 1", url: "https://voiranime.homes/165487-solo-leveling-saison-1-2024.html", slug: "165487-solo-leveling-saison-1-2024", isVf: true, language: "VF" }
    ]);
    const { searchAnime } = await loadNovabox();

    const results = await searchAnime("solo leveling", "va");

    expect(results).toHaveLength(2);
    expect(results[0].language).toBe("VF"); // VF-first ordering
    expect(results[0].url).toContain("solo-leveling");
    expect(results[1].language).toBe("VOSTFR");
    expect(axiosGetMock).not.toHaveBeenCalled(); // page as jamais touchée
    expect(axiosPostMock).not.toHaveBeenCalled();
  });

  it("DLE : la langue sondee des resultats est structurelle (jumeau VOSTFR visible, jamais invisible)", async () => {
    const voiranimeSearch = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/voiranimeClient.js", "voiranimeSearch");
    // Fiche mixte -> deux entrees jumelees, la langue vient du contrat.
    voiranimeSearch.mockResolvedValue([
      {
        title: "Re:Zero - Saison 1",
        url: "https://voiranime.homes/140001-rezero-saison-1-2020.html",
        slug: "140001-rezero-saison-1-2020",
        isVf: true,
        language: "VF",
      },
      {
        title: "Re:Zero - Saison 1",
        url: "https://voiranime.homes/140001-rezero-saison-1-2020.html",
        slug: "140001-rezero-saison-1-2020~vostfr",
        isVf: false,
        language: "VOSTFR",
      },
    ]);
    const { searchAnime } = await loadNovabox();

    const results = await searchAnime("rezero", "va");

    expect(results).toHaveLength(2);
    expect(results[0].language).toBe("VF"); // VF-first inchangé
    expect(results[0].subtitle).toBe("VF");
    expect(results[1].language).toBe("VOSTFR"); // jumeau -> VOSTFR
    expect(results[1].subtitle).toBe("VOSTFR");
  });

  it("no flag → the EFFECTIVE DEFAULT (as, 9.20/owner 06/12) — va is never touched", async () => {
    const nakanimeSearch0 = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/nakanimeClient.js", "nakanimeSearch");
    nakanimeSearch0.mockClear();
    const voiranimeSearch = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/voiranimeClient.js", "voiranimeSearch");
    voiranimeSearch.mockClear();
    axiosGetMock.mockResolvedValue({ status: 200, data: SAMA_CATALOG_HTML });
    const { searchAnime } = await loadNovabox();

    const results = await searchAnime("zzz");

    expect(results).toEqual([]); // réponse vide = la réponse (pas de bascule va)
    // C'est bien as (page /catalogue/) qui a cherché — l'absence de match
    // reste locale (catalogue indexé, « zzz » n'y figure pas).
    expect(axiosGetMock.mock.calls.some((c: unknown[]) => String(c[0]).includes("/catalogue/"))).toBe(true);
    expect(voiranimeSearch).not.toHaveBeenCalled(); // va jamais touché
    const nakanimeSearch = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/nakanimeClient.js", "nakanimeSearch");
    expect(nakanimeSearch).not.toHaveBeenCalled();
  });

  it("no fallback: an EMPTY result is the answer (explicit as, no second catalog tried)", async () => {
    axiosGetMock.mockResolvedValue({ status: 200, data: SAMA_CATALOG_HTML });
    const nakanimeSearch = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/nakanimeClient.js", "nakanimeSearch");
    const voiranimeSearch = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/voiranimeClient.js", "voiranimeSearch");
    nakanimeSearch.mockClear();
    voiranimeSearch.mockClear();
    const { searchAnime } = await loadNovabox();

    const results = await searchAnime("zzz", "as");

    expect(results).toEqual([]);
    expect(axiosGetMock).toHaveBeenCalled();
    expect(nakanimeSearch).not.toHaveBeenCalled();
    expect(voiranimeSearch).not.toHaveBeenCalled();
  });

  it("catalogue illisible (200, 0 fiche) → échec honnête, jamais de [] déguisé (9.36)", async () => {
    axiosGetMock.mockResolvedValue({ status: 200, data: "<html>cassé</html>" });
    const { searchAnime } = await loadNovabox();
    // Structure changée sans fiches : l'utilisateur voit « indisponible »,
    // pas « aucun résultat » (les deux ne veulent PAS dire la même chose).
    await expect(searchAnime("vinland", "as")).rejects.toThrow();
  });

  it("rejects when the chosen catalog fails (network/403) — no silent rescue", async () => {
    axiosGetMock.mockRejectedValue(Object.assign(new Error("cf 403"), { response: { status: 403 } }));
    const { searchAnime } = await loadNovabox();

    await expect(searchAnime("vinland", "as")).rejects.toThrow(); // as explicite
    const voiranimeSearch = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/voiranimeClient.js", "voiranimeSearch");
    voiranimeSearch.mockRejectedValue(new Error("network down"));
    await expect(searchAnime("vinland")).rejects.toThrow(); // défaut va (9.18rrr)
  });
});

describe("9.41 — index catalogue PERSISTÉ (terrain 13/12 20:42 : IP VPS bloquée en 403)", () => {
  const SITEMAP_XML = `<?xml version="1.0"?>
    <urlset>
      <url><loc>https://anime-sama.tv/catalogue/naruto/</loc></url>
      <url><loc>https://anime-sama.tv/catalogue/naruto/saison1/vostfr/</loc></url>
      <url><loc>https://anime-sama.tv/catalogue/tougen-anki/</loc></url>
    </urlset>`;

  it("réussite réseau → index persisté ; REDÉMARRAGE + bloc 403 → recherche servie depuis le disque", async () => {
    // Phase 1 : sitemap vivant → index en mémoire + persisté sur disque.
    axiosGetMock.mockImplementation(async (url: string) => {
      if (String(url).includes("/sitemap.xml")) return { status: 200, data: SITEMAP_XML };
      if (String(url).includes("/catalogue/")) return { status: 200, data: SAMA_CATALOG_HTML };
      throw new Error(`URL inattendue : ${url}`);
    });
    const { searchAnime } = await loadNovabox();
    const r1 = await searchAnime("naruto", "as");
    expect(r1).toHaveLength(1);
    expect(r1[0].title).toBe("Naruto");
    expect(fs.existsSync(path.join(dataDir, "sama_catalog.json"))).toBe(true);

    // Phase 2 : le process « redémarre » (modules neufs) — le site refuse
    // TOUT (bloc IP 403, cas terrain du 13/12 soir). La recherche doit
    // rester utilisable : l'index disque est servi, fiches RÉELLES.
    vi.resetModules();
    vi.doMock("axios", () => ({ default: { post: axiosPostMock, get: axiosGetMock } }));
    axiosGetMock.mockReset();
    axiosGetMock.mockRejectedValue(Object.assign(new Error("Request failed with status code 403"), { response: { status: 403 } }));
    const { searchAnime: searchAnime2 } = await loadNovabox();

    // Module NEUF (pas le cache mémoire du 1er) : la seule voie est le disque.
    const r2 = await searchAnime2("naruto", "as");

    expect(r2).toHaveLength(1); // servi depuis le disque malgré le bloc total
    expect(r2[0].url).toBe("https://anime-sama.tv/catalogue/naruto/");
  });

  it("backoff 90 s : échec réseau sans index → une SEULE tentative par fenêtre (jamais une requête par frappe)", async () => {
    const err = Object.assign(new Error("Request failed with status code 403"), { response: { status: 403 } });
    axiosGetMock.mockRejectedValue(err);
    const { searchAnime } = await loadNovabox();

    // Requêtes CATALOGUE uniquement (sitemap + page) — la résolution
    // d'origine (lanceur/sonde) reste hors du périmètre du backoff.
    const catalogCalls = () =>
      axiosGetMock.mock.calls.filter((c: unknown[]) => /sitemap\.xml|\/catalogue\//.test(String(c[0]))).length;

    await expect(searchAnime("vinland", "as")).rejects.toThrow(); // échec honnête
    // Un seul tour réseau (sitemap + page) : le retry 9.19i a été
    // court-circuité par le backoff (fast-fail, zéro requête en plus).
    expect(catalogCalls()).toBe(2);

    // Deuxième recherche immédiate (l'utilisateur retape sa requête) :
    // AUCUNE nouvelle requête catalogue — fast-fail, même erreur honnête.
    await expect(searchAnime("vinland", "as")).rejects.toThrow();
    expect(catalogCalls()).toBe(2);
  });

  it("fichier disque frauduleux/corrompu → ignoré (échec honnête, jamais de fausses fiches)", async () => {
    writeFileSync(
      path.join(dataDir, "sama_catalog.json"),
      JSON.stringify({
        at: Date.now(),
        entries: [
          { title: "Fake", url: "https://anime-sama.com/catalogue/fake/" }, // hôte frauduleux
          { title: "Cassé", url: "pas une url" }
        ]
      }),
      "utf-8"
    );
    axiosGetMock.mockRejectedValue(Object.assign(new Error("Request failed with status code 403"), { response: { status: 403 } }));
    const { searchAnime } = await loadNovabox();

    // Aucune fiche frauduleuse n est servie : échec honnête, pas de rescue.
    await expect(searchAnime("fake", "as")).rejects.toThrow();
    await expect(searchAnime("cassé", "as")).rejects.toThrow();
  });
});

describe("source routing wiring pins (the 8.49b lesson: pin the wiring, not just the units)", () => {
  it("novabox never calls nakanimeSearch (dormant mirror since 8.69)", () => {
    const source = fs.readFileSync("src/bot/commands/novabox.ts", "utf8");
    expect(source).not.toMatch(/nakanimeSearch\s*\(/);
  });

  it("the language switch re-filters sourceSeasons locally (no parseSeasons rebuild)", () => {
    const source = fs.readFileSync("src/bot/commands/novabox.ts", "utf8");
    const switchPos = source.indexOf("Handle language switch");
    const seg = source.slice(switchPos, switchPos + 2000);
    expect(seg).toContain("applyPolicyToSession(session, langChoice)");
    expect(seg).not.toContain("await parseSeasons(");
  });

  it("NEBULA_ANIME_PROXY is documented in .env.example (Cloudflare escape hatch)", () => {
    const env = fs.readFileSync(".env.example", "utf8");
    expect(env).toContain("NEBULA_ANIME_PROXY");
  });

  it("NEBULA_VOSTFR_FALLBACK is gone everywhere (mono-source strict)", () => {
    expect(fs.readFileSync(".env.example", "utf8")).not.toContain("NEBULA_VOSTFR_FALLBACK");
    expect(fs.readFileSync("src/bot/commands/novabox.ts", "utf8")).not.toContain("NEBULA_VOSTFR_FALLBACK");
  });

  // 8.70 — field-report UX pins (owner's first .a test, 2026-09-21)
  it("the season screen never stacks the policy header AND the switch hint (8.70)", () => {
    const source = fs.readFileSync("src/bot/commands/novabox.ts", "utf8");
    // def + exactly 2 call sites (both screens)
    expect(source.split("seasonScreenLanguageHint(").length - 1).toBe(3);
    // both call sites are the hint arm of a ternary whose other arm is the header
    expect((source.match(/\? wired\.header \+ /g) || []).length).toBe(2);
    // the old stacked label ("langue demandee absente" suffix) is gone
    expect(source).not.toContain("langue demand\u00e9e absente)_");
  });

  it("a lone catalog flag answers with help, not a literal search (8.70)", () => {
    const source = fs.readFileSync("src/bot/commands/novabox.ts", "utf8");
    const guard = source.indexOf('["as", "va"].includes((args[0] || "").toLowerCase()');
    expect(guard).toBeGreaterThan(0);
    // the guard sits BEFORE the usage screen and before any searchAnime call
    const usagePos = source.indexOf("// If no args and no active session, show usage");
    expect(guard).toBeLessThan(usagePos);
  });

  it("session timeout is 10 minutes with a French expiry message (8.70)", () => {
    const source = fs.readFileSync("src/bot/commands/novabox.ts", "utf8");
    expect(source).toContain("10 * 60 * 1000");
    expect(source).toContain("Session expirée");
    expect(source).not.toContain("Session Expired:");
  });
});

describe("9.19i — 403/503 transitoire : UN retry avant l'échec honnête (terrain 01/11 03:47)", () => {
  it("403 puis succès → résultats livrés (le retry a bien eu lieu)", async () => {
    const voiranimeSearch = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/voiranimeClient.js", "voiranimeSearch");
    voiranimeSearch.mockClear(); // ce harnais ne fait pas clearAllMocks : on repart de zéro
    voiranimeSearch
      .mockRejectedValueOnce({ response: { status: 403 } })
      .mockResolvedValue([
        { title: "Kill Blue VF", url: "https://voir-anime.to/anime/kill-blue-vf/", slug: "kill-blue-vf", isVf: true }
      ]);
    const { searchAnime } = await loadNovabox();

    const results = await searchAnime("kill blue", "va");

    expect(results).toHaveLength(1); // livré : le blocage transitoire n'a rien coûté
    // ≥ 2 appels : le 1er (403) + le retry qui réussit (la complétion de
    // franchise peut en ajouter — on ne pinne pas ce détail interne ici).
    expect(voiranimeSearch.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("403 persistant → l'erreur remonte, sans boucle (1 essai + 1 retry)", async () => {
    const voiranimeSearch = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/voiranimeClient.js", "voiranimeSearch");
    voiranimeSearch.mockClear();
    voiranimeSearch.mockRejectedValue({ response: { status: 403 } });
    const { searchAnime } = await loadNovabox();

    await expect(searchAnime("kill blue", "va")).rejects.toMatchObject({ response: { status: 403 } });
    expect(voiranimeSearch).toHaveBeenCalledTimes(2); // le throw interrompt les variantes : exactement 1 + 1
  });

  it("les autres erreurs (réseau, timeout) ne déclenchent AUCUN retry", async () => {
    const voiranimeSearch = await loadFn<ReturnType<typeof vi.fn>>("../src/bot/services/voiranimeClient.js", "voiranimeSearch");
    voiranimeSearch.mockClear();
    voiranimeSearch.mockRejectedValue({ code: "ECONNABORTED" });
    const { searchAnime } = await loadNovabox();

    await expect(searchAnime("kill blue", "va")).rejects.toMatchObject({ code: "ECONNABORTED" });
    expect(voiranimeSearch).toHaveBeenCalledTimes(1);
  });
});
