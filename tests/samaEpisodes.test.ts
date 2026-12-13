import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 9.20 — episodes anime-sama depuis la page saison (terrain VPS 06/12/2026).
 *
 * episodes.js est mort (404). La page saison porte :
 *   <script data-source="bdd">var eps1 = ["lien:35247", …]; var eps2 = […]</script>
 *   var epsJeton = "842.…"  (horodaté — page et résolution même passe)
 * chaque « lien:NNN » se résout via GET /api/lien.php?j={jeton}&l={NNN} → {"u": url}.
 *
 * Fixtures = dump réel de la sortie sama-check (Reincarnated as a Sword s2
 * vostfr) : ids et jeton véridiques.
 */

let axiosGetMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  axiosGetMock = vi.fn();
  vi.resetModules();
  vi.doMock("axios", () => ({ default: { get: axiosGetMock, post: vi.fn() } }));
  vi.doMock("../src/bot/urlSafety.js", async (importOriginal) => {
    const orig = await importOriginal<Record<string, unknown>>();
    return { ...orig, isSafeDownloadUrl: vi.fn(async () => true) };
  });
});

afterEach(() => {
  vi.doUnmock("axios");
  vi.doUnmock("../src/bot/urlSafety.js");
});

const JETON = "842.1796641200.9140d05a09fb48d3abd65507";
const SEASON_URL = "https://anime-sama.to/catalogue/reincarnated-as-a-sword/saison2/vostfr/";

/** Dump réel (sama-check 06/12) — eps1 = liste ansembed, 10 entrées. */
const SEASON_HTML = `
  <div id="sousBlocMiddle" class="col-span-8"><!-- liste épisodes -->
  <script data-source="bdd">var eps1 = ["lien:35247","lien:35252","lien:35257","lien:35262","lien:35267","lien:35272","lien:35276","lien:282234","lien:295419","lien:309498"]; var eps2 = ["lien:35248","lien:35253","lien:35258","lien:35263","lien:35268"];</script>
  </div>
  <script>var stockLien = {"35267":["ansembed.net"],"35268":["voe.sx"]}; var epsJeton = "${JETON}"; var epsOrdreFinal = true;</script>
  <script defer src="/js/contenu/videos.js?v=1795228758"></script>
`;

/** Contenu episodes.js historique (pré-12/2026) : URLs directes, pas de jeton. */
const LEGACY_JS = `var eps1 = ['https://ansembed.net/embed-a.html','https://ansembed.net/embed-b.html'];\nvar eps2 = ['https://uqload.vc/embed-a.html'];`;

const apiOf = (l: string) =>
  `https://anime-sama.to/api/lien.php?j=${encodeURIComponent(JETON)}&l=${l}`;

async function loadService() {
  return await import("../src/bot/services/samaEpisodes.js");
}

describe("9.20 — parseSamaSeasonRefs (pur, fixture terrain)", () => {
  it("extrait le jeton et les listes de refs (eps1 ansembed = 10 entrées)", async () => {
    const { parseSamaSeasonRefs } = await loadService();
    const refs = parseSamaSeasonRefs(SEASON_HTML)!;
    expect(refs.jeton).toBe(JETON);
    expect(Object.keys(refs.lists).sort()).toEqual(["1", "2"]);
    expect(refs.lists[1]).toHaveLength(10);
    expect(refs.lists[1][0]).toBe("lien:35247");
    expect(refs.lists[2]).toHaveLength(5);
  });

  it("contenu episodes.js historique (URLs, sans jeton) -> null (repli)", async () => {
    const { parseSamaSeasonRefs } = await loadService();
    expect(parseSamaSeasonRefs(LEGACY_JS)).toBeNull();
  });

  it("page sans jeton -> null ; entrées URL directes tolérées à côté des refs", async () => {
    const { parseSamaSeasonRefs } = await loadService();
    expect(parseSamaSeasonRefs('<script>var eps1 = ["lien:35247"];</script>')).toBeNull();
    const mixed = `<script>var eps1 = ["lien:35247","https://direct.example/e1"];</script><script>var epsJeton = "${JETON}";</script>`;
    const refs = parseSamaSeasonRefs(mixed)!;
    expect(refs.lists[1]).toEqual(["lien:35247", "https://direct.example/e1"]);
  });
});

describe("9.20 — resolveSamaLienRefs (api/lien.php)", () => {
  it("résout chaque ref (j + l + Referer saison) et préserve listes et ordre", async () => {
    axiosGetMock.mockImplementation(async (url: string) => {
      if (!url.includes("api/lien.php")) throw new Error(`URL inattendue : ${url}`);
      const l = (url.match(/[?&]l=(\d+)/) || [])[1];
      return { data: { u: `https://ansembed.net/embed-${l}.html` } };
    });
    const { parseSamaSeasonRefs, resolveSamaLienRefs } = await loadService();
    const refs = parseSamaSeasonRefs(SEASON_HTML)!;

    const out = await resolveSamaLienRefs(SEASON_URL, refs);

    expect(Object.keys(out).sort()).toEqual(["1", "2"]);
    expect(out[1]).toHaveLength(10);
    expect(out[1][0]).toBe("https://ansembed.net/embed-35247.html");
    expect(out[2][0]).toBe("https://ansembed.net/embed-35248.html");
    // Contrat d'appel : jeton + id + Referer = page saison.
    const first = axiosGetMock.mock.calls.find((c: unknown[]) => String(c[0]) === apiOf("35247"))!;
    expect(first).toBeTruthy();
    expect((first[1] as { headers: Record<string, string> }).headers.Referer).toBe(SEASON_URL);
    // 15 refs uniques, 15 appels (seconde passe incluse si échec — ici aucun).
    expect(axiosGetMock).toHaveBeenCalledTimes(15);
  });

  it("un lien en échec a une SECONDE passe puis est abandonné sans perdre les autres", async () => {
    const calls = new Map<string, number>();
    axiosGetMock.mockImplementation(async (url: string) => {
      const l = (url.match(/[?&]l=(\d+)/) || [])[1];
      const n = (calls.get(l) || 0) + 1;
      calls.set(l, n);
      if (l === "35252") {
        if (n === 1) throw new Error("boom"); // échec réseau -> 2e passe
        return { data: { u: "https://ansembed.net/embed-35252.html" } };
      }
      if (l === "309498") throw new Error("permanently down"); // échec définitif
      return { data: { u: `https://ansembed.net/embed-${l}.html` } };
    });
    const { parseSamaSeasonRefs, resolveSamaLienRefs } = await loadService();
    const refs = parseSamaSeasonRefs(SEASON_HTML)!;

    const out = await resolveSamaLienRefs(SEASON_URL, refs);

    expect(calls.get("35252")).toBe(2); // retry effectif
    expect(out[1]).toContain("https://ansembed.net/embed-35252.html"); // récupéré
    expect(out[1]).not.toContain("https://ansembed.net/embed-309498.html"); // abandonné
    expect(out[1]).toHaveLength(9); // les autres tiennent bon
  });

  it("URL directes passent telles quelles : aucun appel api pour elles", async () => {
    axiosGetMock.mockImplementation(async (url: string) => {
      const l = (url.match(/[?&]l=(\d+)/) || [])[1];
      return { data: { u: `https://ansembed.net/embed-${l}.html` } };
    });
    const { resolveSamaLienRefs } = await loadService();
    const out = await resolveSamaLienRefs(SEASON_URL, {
      jeton: JETON,
      lists: { 1: ["lien:35247", "https://direct.example/e1"] }
    });
    expect(out[1]).toEqual(["https://ansembed.net/embed-35247.html", "https://direct.example/e1"]);
    expect(axiosGetMock).toHaveBeenCalledTimes(1);
  });
});

describe("9.20 — parseEpisodes (novabox, voie complète du bot)", () => {
  async function loadNovabox() {
    return await import("../src/bot/commands/novabox.js");
  }

  it("jsUrl episodes.js -> page saison + api/lien.php -> listes résolues (nouveau site)", async () => {
    axiosGetMock.mockImplementation(async (url: string) => {
      if (url === SEASON_URL) return { status: 200, data: SEASON_HTML };
      if (url.includes("api/lien.php")) {
        const l = (url.match(/[?&]l=(\d+)/) || [])[1];
        return { status: 200, data: { u: `https://ansembed.net/embed-${l}.html` } };
      }
      throw new Error(`URL inattendue : ${url}`);
    });
    const { parseEpisodes } = await loadNovabox();

    const lists = await parseEpisodes(SEASON_URL + "episodes.js");

    expect(Object.keys(lists).sort()).toEqual(["1", "2"]);
    expect(lists[1]).toHaveLength(10);
    expect(lists[1][0]).toBe("https://ansembed.net/embed-35247.html");
    // La page saison a bien été interrogée (et PAS episodes.js).
    const urls = axiosGetMock.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(urls).toContain(SEASON_URL);
    expect(urls.every((u) => !u.endsWith("episodes.js"))).toBe(true);
  });

  it("page muette + episodes.js vivant -> parse historique inchangé (repli)", async () => {
    axiosGetMock.mockImplementation(async (url: string) => {
      if (url === SEASON_URL) return { status: 200, data: "<html>page sans jeton ni refs</html>" };
      if (url.endsWith("episodes.js")) return { status: 200, data: LEGACY_JS };
      throw new Error(`URL inattendue : ${url}`);
    });
    const { parseEpisodes } = await loadNovabox();

    const lists = await parseEpisodes(SEASON_URL + "episodes.js");

    expect(lists[1]).toEqual([
      "https://ansembed.net/embed-a.html",
      "https://ansembed.net/embed-b.html"
    ]);
  });

  it("page 404 ET episodes.js 404 -> {} honnête, jamais d'exception (wiring protégé)", async () => {
    axiosGetMock.mockRejectedValue(new Error("404"));
    const { parseEpisodes } = await loadNovabox();
    await expect(parseEpisodes(SEASON_URL + "episodes.js")).resolves.toEqual({});
  });

  it("9.40 (terrain 13/12 soir) : 502 TRANSITOIRE -> nouvel essai 1,5 s -> listes résolues", async () => {
    // Le site renvoie 502 Bad Gateway en pointe du soir : UN nouvel essai
    // suffit (même pattern que la recherche 9.19i et la sonde langue).
    let seasonCalls = 0;
    axiosGetMock.mockImplementation(async (url: string) => {
      if (url === SEASON_URL) {
        seasonCalls++;
        if (seasonCalls === 1) {
          throw Object.assign(new Error("Request failed with status code 502"), { response: { status: 502 } });
        }
        return { status: 200, data: SEASON_HTML };
      }
      if (url.includes("api/lien.php")) {
        const l = (url.match(/[?&]l=(\d+)/) || [])[1];
        return { status: 200, data: { u: `https://ansembed.net/embed-${l}.html` } };
      }
      throw new Error(`URL inattendue : ${url}`);
    });
    const { parseEpisodes } = await loadNovabox();

    const lists = await parseEpisodes(SEASON_URL + "episodes.js");

    expect(Object.keys(lists).sort()).toEqual(["1", "2"]); // fiche sauvée par le retry
    expect(seasonCalls).toBe(2);
  });

  it("9.40 : 502 PERSISTANT -> {} honnête SANS toucher episodes.js (repli mort supprimé)", async () => {
    // episodes.js est vivant dans ce mock : si le repli tournait encore
    // après un échec de page saison, on obtiendrait des listes (piège).
    axiosGetMock.mockImplementation(async (url: string) => {
      if (url === SEASON_URL) {
        throw Object.assign(new Error("Request failed with status code 502"), { response: { status: 502 } });
      }
      if (url.endsWith("episodes.js")) return { status: 200, data: LEGACY_JS };
      throw new Error(`URL inattendue : ${url}`);
    });
    const { parseEpisodes } = await loadNovabox();

    const lists = await parseEpisodes(SEASON_URL + "episodes.js");

    expect(lists).toEqual({});
    const urls = axiosGetMock.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(urls.every((u) => !u.endsWith("episodes.js"))).toBe(true); // zéro requête au cadavre
  });

  it("9.40 : parseSeasons résiste aussi au 502 transitoire (page animé)", async () => {
    const ANIME_URL = "https://anime-sama.to/catalogue/test-anime/";
    let calls = 0;
    axiosGetMock.mockImplementation(async (url: string) => {
      if (url === ANIME_URL) {
        calls++;
        if (calls === 1) {
          throw Object.assign(new Error("Request failed with status code 502"), { response: { status: 502 } });
        }
        return {
          status: 200,
          data: '<script>panneauAnime("Saison 1", "saison1/vostfr");</script>'
        };
      }
      throw new Error(`URL inattendue : ${url}`);
    });
    const { parseSeasons } = await loadNovabox();

    const seasons = await parseSeasons(ANIME_URL);

    expect(seasons).toHaveLength(1);
    expect(seasons[0].subPath).toBe("saison1/vostfr");
    expect(calls).toBe(2);
  });
});
