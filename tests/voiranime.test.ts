import { describe, it, expect, vi, beforeEach } from "vitest";

// Le client DLE fait ses requetes via safeAxiosGet (episodes API) et
// axios.post (recherche AJAX) — on les mocke ; les fixtures viennent des
// captures REELLES de la sonde CI du 05/12/2026 (runs 47586506935 →
// 47587520590) sur voiranime.homes.
const { mockedSafeGet } = vi.hoisted(() => ({ mockedSafeGet: vi.fn() }));
vi.mock("axios", () => ({ default: { get: vi.fn(), post: vi.fn() } }));
vi.mock("../src/bot/urlSafety.js", async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, safeAxiosGet: mockedSafeGet };
});

import {
  parseVoiranimeSearch,
  parseVoiranimeEpisodesApi,
  parseVoiranimeNewsId,
  voiranimeSlugFamily,
  voiranimeEpisodesFromMap,
  resolveVoiranimeSeason,
  organizeVfSelection,
  voiranimeSeasonLanguages,
  voiranimeSearch,
  voiranimeEpisodes,
  voiranimeEpisodeMirrors,
  voiranimeEpisodePlayer,
  completeVoiranimeFranchises,
  __resetVoiranimeCacheForTests
} from "../src/bot/services/voiranimeClient.js";
import axios from "axios";

const mockedPost = vi.mocked(axios.post);

// ------------------------------------------------------------------ fixtures
// Reponse REELLE de POST /engine/ajax/search.php?query=black+clover
// (capture D11 — la page de recherche du site est cassee, l AJAX marche).
const SEARCH_HTML = `
<div class='search-item' onclick="location.href='/1498010-black-clover-lpe-de-lempereur-mage-saison-1-2023.html'"><div class='search-poster'><img src='https://image.tmdb.org/t/p/w500/qaarUnW73aFRvpPqG6a0XNJfvnD.jpg' alt='Black Clover : L'épée de l'empereur-mage' loading='lazy'></div><div class='search-info'><div class='search-title'>Black Clover : L'épée de l'empereur-mage (2023)</div></div></div>
<div class='search-item' onclick="location.href='/1499021-black-clover-saison-2-2026.html'"><div class='search-poster'><img src='https://image.tmdb.org/t/p/w500/58NUAlo3wlBY7MWZsjmcmQqeKJl.jpg' alt='Black Clover - Saison 2' loading='lazy'></div><div class='search-info'><div class='search-title'>Black Clover - Saison 2 (2026)</div></div></div>
<div class='search-item' onclick="location.href='/165487-black-clover-saison-1-2017.html'"><div class='search-poster'><img src='https://image.tmdb.org/t/p/w500/xlsraRYuv2BeBfjIUyVOTDeksM6.jpg' alt='Black Clover - Saison 1' loading='lazy'></div><div class='search-info'><div class='search-title'>Black Clover - Saison 1 (2017)</div></div></div>
`;

// Reponse REELLE de GET /engine/ajax/manga_episodes_api.php?id=1499021
// (capture D10) — vf : 7 episodes, vostfr : 10, 2 miroirs (vidzy + luluvid
// servant lplaygo.com).
const EPISODES_JSON = JSON.stringify({
  vf: {
    "1": { vidzy: "https://vidzy.live/embed-0a8hkcu6xyso.html", luluvid: "https://lplaygo.com/e/619ibzb0nlrf" },
    "2": { vidzy: "https://vidzy.live/embed-560icogyoine.html", luluvid: "https://lplaygo.com/e/5wsgmda8gf70" },
    "3": { vidzy: "https://vidzy.live/embed-pxnrsqn6zvkv.html", luluvid: "https://lplaygo.com/e/jvvcwccakkth" },
    "4": { vidzy: "https://vidzy.live/embed-nerybcspjzyf.html", luluvid: "https://lplaygo.com/e/cabsoaj7alzj" },
    "5": { vidzy: "https://vidzy.live/embed-lh10dmo4w9s.html", luluvid: "https://lplaygo.com/e/h2z2s9k1lz3q" },
    "6": { vidzy: "https://vidzy.live/embed-y0tffo2hcmx.html", luluvid: "https://lplaygo.com/e/6v8xsq09yq4d" },
    "7": { vidzy: "https://vidzy.live/embed-9j3zxfnu7pq.html", luluvid: "https://lplaygo.com/e/r7m1nd0h8w2e" }
  },
  vostfr: {
    "1": { vidzy: "https://vidzy.live/embed-br2pz8fxifzr.html", luluvid: "https://lplaygo.com/e/652x93kyxups" },
    "2": { vidzy: "https://vidzy.live/embed-4kn0d6mnig1z.html", luluvid: "https://lplaygo.com/e/bh0jkimxqeiv" },
    "3": { vidzy: "https://vidzy.live/embed-nmr4lvf8pfqj.html", luluvid: "https://lplaygo.com/e/dbt5op0b9ern" },
    "4": { vidzy: "https://vidzy.live/embed-bsvq1zxfclus.html", luluvid: "https://lplaygo.com/e/gxihvravmjcm" },
    "5": { vidzy: "https://vidzy.live/embed-2hd6msvih3a.html", luluvid: "https://lplaygo.com/e/8u3wklr1fygp" },
    "6": { vidzy: "https://vidzy.live/embed-vjup9xy3rwk.html", luluvid: "https://lplaygo.com/e/t4l2zqe7b9xn" },
    "7": { vidzy: "https://vidzy.live/embed-8jm3klv2sqt.html", luluvid: "https://lplaygo.com/e/yf0sqx21hjwb" },
    "8": { vidzy: "https://vidzy.live/embed-hr7x9bz2fve.html", luluvid: "https://lplaygo.com/e/w5u9mz3jvdl" },
    "9": { vidzy: "https://vidzy.live/embed-3nk8wfq5rtp.html", luluvid: "https://lplaygo.com/e/q2p7vc6ymkd" },
    "10": { vidzy: "https://vidzy.live/embed-f9d1lsc2ueh.html", luluvid: "https://lplaygo.com/e/z4hjxd6wngf" }
  }
});

// Fiche VOSTFR-seule (capture D10, Zombie s1 : vf vide).
const EPISODES_VOSTFR_ONLY = JSON.stringify({
  vf: {},
  vostfr: {
    "1": { vidzy: "https://vidzy.live/embed-br2pz8fxifzr.html", luluvid: "https://lplaygo.com/e/652x93kyxups" },
    "2": { vidzy: "https://vidzy.live/embed-4kn0d6mnig1z.html", luluvid: "https://lplaygo.com/e/bh0jkimxqeiv" }
  }
});

const FICHE_S2 = "https://voiranime.homes/1499021-black-clover-saison-2-2026.html";

function mockEpisodesApi(json: string) {
  mockedSafeGet.mockResolvedValue({ status: 200, data: json });
}

beforeEach(() => {
  __resetVoiranimeCacheForTests();
  mockedPost.mockReset();
  mockedSafeGet.mockReset();
});

// ------------------------------------------------------------ parse recherche

describe("parseVoiranimeSearch (DLE : fragments search-item)", () => {
  it("extrait les entrees : slug {newsid}-{slug}, titre de .search-title, dedupe", () => {
    const r = parseVoiranimeSearch(SEARCH_HTML);
    expect(r).toHaveLength(3);
    expect(r[0].slug).toBe("1498010-black-clover-lpe-de-lempereur-mage-saison-1-2023");
    expect(r[0].title).toBe("Black Clover : L'épée de l'empereur-mage (2023)");
    expect(r[0].url).toBe("https://voiranime.homes/1498010-black-clover-lpe-de-lempereur-mage-saison-1-2023.html");
    expect(r[1].slug).toBe("1499021-black-clover-saison-2-2026");
  });

  it("html vide ou sans item : liste vide", () => {
    expect(parseVoiranimeSearch("")).toEqual([]);
    expect(parseVoiranimeSearch("<div>rien</div>")).toEqual([]);
  });
});

// ----------------------------------------------------------- newsid / famille

describe("parseVoiranimeNewsId", () => {
  it("extrait le newsid des URLs fiche DLE et des handles", () => {
    expect(parseVoiranimeNewsId(FICHE_S2)).toBe(1499021);
    expect(parseVoiranimeNewsId("https://voiranime.homes/index.php?newsid=1499021")).toBe(1499021);
    expect(parseVoiranimeNewsId(`${FICHE_S2}#vaep=vf:3`)).toBe(1499021);
    expect(parseVoiranimeNewsId("https://voiranime.homes/manga-streaming-1/")).toBeNull();
  });
});

describe("voiranimeSlugFamily (DLE)", () => {
  it("base + saison depuis le slug DLE ; l annee finale n est pas une saison", () => {
    const f = voiranimeSlugFamily("1499021-black-clover-saison-2-2026");
    expect(f.season).toBe(2);
    expect(f.base).toBe("black-clover");
  });

  it("le jumeau ~vostfr est marqué VOSTFR et garde la meme famille", () => {
    const f = voiranimeSlugFamily("1499021-black-clover-saison-2-2026~vostfr");
    expect(f.language).toBe("VOSTFR");
    expect(f.season).toBe(2);
    expect(f.base).toBe("black-clover");
  });
});

// ------------------------------------------------------------ episodes (API)

describe("parseVoiranimeEpisodesApi + voiranimeEpisodesFromMap", () => {
  it("parse les deux cartes de langue et filtre les reponses vides", () => {
    const m = parseVoiranimeEpisodesApi(EPISODES_JSON)!;
    expect(Object.keys(m.vf)).toHaveLength(7);
    expect(Object.keys(m.vostfr)).toHaveLength(10);
    expect(m.vf["1"].vidzy).toContain("vidzy.live/embed-");
    expect(parseVoiranimeEpisodesApi("{}")).toBeNull();
    expect(parseVoiranimeEpisodesApi("pas du json")).toBeNull();
  });

  it("liste positionnelle triee avec handles #vaep=vf:N", () => {
    const m = parseVoiranimeEpisodesApi(EPISODES_JSON)!;
    const eps = voiranimeEpisodesFromMap(m.vf, FICHE_S2, "vf");
    expect(eps).toHaveLength(7);
    expect(eps[0].n).toBe(1);
    expect(eps[0].url).toBe(`${FICHE_S2}#vaep=vf:1`);
    expect(eps[6].label).toBe("Épisode 7");
  });
});

describe("voiranimeEpisodes (langue demandee, repli honnete)", () => {
  it("VF demande : la carte vf (7 episodes)", async () => {
    mockEpisodesApi(EPISODES_JSON);
    const eps = await voiranimeEpisodes(FICHE_S2, "VF");
    expect(eps).toHaveLength(7);
    expect(eps[0].url).toBe(`${FICHE_S2}#vaep=vf:1`);
  });

  it("VOSTFR demande : la carte vostfr (10 episodes)", async () => {
    mockEpisodesApi(EPISODES_JSON);
    const eps = await voiranimeEpisodes(FICHE_S2, "VOSTFR");
    expect(eps).toHaveLength(10);
    expect(eps[9].url).toBe(`${FICHE_S2}#vaep=vostfr:10`);
  });

  it("sans langue : vf par defaut quand elle existe, vostfr sinon", async () => {
    mockEpisodesApi(EPISODES_JSON);
    expect((await voiranimeEpisodes(FICHE_S2)).length).toBe(7);
    __resetVoiranimeCacheForTests();
    mockEpisodesApi(EPISODES_VOSTFR_ONLY);
    expect((await voiranimeEpisodes(FICHE_S2)).length).toBe(2);
  });

  it("VF demande sur une fiche VOSTFR-seule : repli vostfr (langue reellement servie)", async () => {
    mockEpisodesApi(EPISODES_VOSTFR_ONLY);
    const eps = await voiranimeEpisodes(FICHE_S2, "VF");
    expect(eps[0].url).toContain("#vaep=vostfr:1");
  });

  it("URL sans newsid ou API muette : liste vide, jamais d exception", async () => {
    expect(await voiranimeEpisodes("https://voiranime.homes/")).toEqual([]);
    mockedSafeGet.mockRejectedValue(new Error("reseau"));
    expect(await voiranimeEpisodes(FICHE_S2, "VF")).toEqual([]);
  });
});

// ------------------------------------------------------------- lecteurs

describe("voiranimeEpisodeMirrors / voiranimeEpisodePlayer", () => {
  it("tous les miroirs d un episode, vidzy en tete (preference extracteur)", async () => {
    mockEpisodesApi(EPISODES_JSON);
    const mirrors = await voiranimeEpisodeMirrors(`${FICHE_S2}#vaep=vf:1`);
    expect(mirrors).toEqual([
      "https://vidzy.live/embed-0a8hkcu6xyso.html",
      "https://lplaygo.com/e/619ibzb0nlrf"
    ]);
  });

  it("le meilleur miroir seul (contrat historique)", async () => {
    mockEpisodesApi(EPISODES_JSON);
    expect(await voiranimeEpisodePlayer(`${FICHE_S2}#vaep=vf:1`)).toBe(
      "https://vidzy.live/embed-0a8hkcu6xyso.html"
    );
  });

  it("handle invalide : vide/null, sans exception", async () => {
    expect(await voiranimeEpisodeMirrors(FICHE_S2)).toEqual([]);
    expect(await voiranimeEpisodePlayer(FICHE_S2)).toBeNull();
  });
});

// ------------------------------------------------------- langues (la sonde)

describe("voiranimeSeasonLanguages (langue structurelle par API)", () => {
  it("fiche mixte : vf et vostfr vrais", async () => {
    mockEpisodesApi(EPISODES_JSON);
    expect(await voiranimeSeasonLanguages(FICHE_S2)).toEqual({ hasVf: true, hasVostfr: true });
  });

  it("fiche VOSTFR-seule", async () => {
    mockEpisodesApi(EPISODES_VOSTFR_ONLY);
    expect(await voiranimeSeasonLanguages(FICHE_S2)).toEqual({ hasVf: false, hasVostfr: true });
  });
});

// ----------------------------------------------------------- recherche (rezo)

describe("voiranimeSearch (twins de langue pour les fiches mixtes)", () => {
  it("fiche mixte -> entree VF + jumeau VOSTFR (~vostfr) ; vostfr-seule -> entree unique", async () => {
    mockedPost.mockResolvedValue({ status: 200, data: SEARCH_HTML });
    mockEpisodesApi(EPISODES_JSON); // toutes les fiches -> mixtes
    const r = await voiranimeSearch("black clover");
    // 3 fiches x 2 langues = 6 entrees
    expect(r).toHaveLength(6);
    const s2vf = r.find((x) => x.slug === "1499021-black-clover-saison-2-2026");
    const s2vostfr = r.find((x) => x.slug === "1499021-black-clover-saison-2-2026~vostfr");
    expect(s2vf?.isVf).toBe(true);
    expect(s2vostfr?.isVf).toBe(false);
    expect(s2vostfr?.url).toBe(s2vf?.url);
  });

  it("vostfr-seule : une seule entree, pas de jumeau", async () => {
    mockedPost.mockResolvedValue({ status: 200, data: SEARCH_HTML });
    mockEpisodesApi(EPISODES_VOSTFR_ONLY);
    const r = await voiranimeSearch("black clover");
    expect(r).toHaveLength(3);
    expect(r.every((x) => !x.isVf)).toBe(true);
  });

  it("recherche en echec reseau : liste vide honnete (pas d exception)", async () => {
    mockedPost.mockRejectedValue(new Error("reseau"));
    mockEpisodesApi(EPISODES_JSON);
    expect(await voiranimeSearch("black clover")).toEqual([]);
  });
});

// -------------------------------------------------------------- franchise

describe("completeVoiranimeFranchises (pas de regression)", () => {
  it("echec reseau de la complétion -> liste inchangee", async () => {
    const base = parseVoiranimeSearch(SEARCH_HTML);
    mockedPost.mockRejectedValue(new Error("reseau"));
    const out = await completeVoiranimeFranchises(base);
    expect(out).toEqual(base);
  });

  it("resultats vides -> inchangé", async () => {
    expect(await completeVoiranimeFranchises([])).toEqual([]);
  });
});

// ------------------------------------------------------------ saisons/écran

describe("resolveVoiranimeSeason (DLE : -saison-N, l annee n est pas une saison)", () => {
  const entries = parseVoiranimeSearch(SEARCH_HTML).map((r) => ({
    title: r.title,
    slug: r.slug,
    url: r.url,
    isVf: r.isVf
  }));

  it("saison 2 -> l entree -saison-2- (pas le film ni s1)", () => {
    const picked = resolveVoiranimeSeason(entries, 2)!;
    expect(picked.slug).toBe("1499021-black-clover-saison-2-2026");
  });

  it("saison 1 -> l entree -saison-1- de la SERIE (pas le film)", () => {
    const picked = resolveVoiranimeSeason(entries, 1)!;
    expect(picked.slug).toBe("165487-black-clover-saison-1-2017");
  });

  it("saison inexistante -> repli sur la premiere entree non-film", () => {
    const picked = resolveVoiranimeSeason(entries, 9)!;
    expect(picked.slug).toBe("1499021-black-clover-saison-2-2026");
  });

  it("liste vide -> null", () => {
    expect(resolveVoiranimeSeason([], 1)).toBeNull();
  });
});

describe("organizeVfSelection (DLE : une fiche par saison)", () => {
  it("franchises regroupees, saisons croissantes, films en fin, annee depouillee", () => {
    const organized = organizeVfSelection(parseVoiranimeSearch(SEARCH_HTML));
    expect(organized.map((o) => o.label)).toEqual([
      "Black Clover — Saison 1",
      "Black Clover — Saison 2",
      "Black Clover : L'épée de l'empereur-mage — Film"
    ]);
    expect(organized[0].baseTitle).toBe("Black Clover");
    expect(organized[2].isFilm).toBe(true);
  });
});
